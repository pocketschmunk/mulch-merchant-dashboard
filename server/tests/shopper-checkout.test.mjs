import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createShopperCheckout, schemaReady, SHOPPER_CART_QUERY } from '../src/shopper-checkout.js';
import { WhopProvider } from '../../fee-service/src/whop.js';
import { FeeError, POLICY_VERSION } from '../../fee-service/src/policy.js';
import { FakeProvider, money } from '../../fee-service/tests/fixtures.mjs';
import { Vault } from '../../fee-service/src/vault.js';
import { Repository } from '../../fee-service/src/repository.js';
import { snapshotMac, openOrderSnapshot, buildShopperOrderPayload } from '../src/shopper-order-contract.js';
import { ShopperWhopProvider } from '../src/shopper-whop.js';

const parent = 'biz_9mMz04b8KEJcd7';
const live = { APP_ORIGIN: 'https://shopper.example.test', MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes', MULCH_TRANSACTION_FEES_ENABLED: 'yes',
  WHOP_ENVIRONMENT: 'production', WHOP_PLATFORM_ACCOUNT_ID: parent, WHOP_API_KEY: 'SYNTHETIC_PAYMENT_ONLY',
  MULCH_MERCHANT_WHOP_API_KEY: 'SYNTHETIC_ONBOARDING_ONLY', MULCH_BILLING_API_KEY: 'SYNTHETIC_BILLING_ONLY', PAYLOAD_ENCRYPTION_KEY: '3'.repeat(64),
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'true', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'true', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'true', BUYER_FEES_DISABLED_VERIFIED: 'true' };

// Parent-owned disposable PostgreSQL only: no implicit database URL or local
// cluster startup. Each fixture gets an independent schema in that one suite.
const testConnection = process.env.TEST_DATABASE_URL;
const isolatedPostgres = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(testConnection);
if (isolatedPostgres) {
  const database = new URL(testConnection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1'
    || !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search) {
    throw new Error('Only an explicitly disposable loopback PostgreSQL fixture is permitted.');
  }
}
async function isolatedCheckoutDatabase() {
  assert.equal(isolatedPostgres, true);
  const schema = `shopper_checkout_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testConnection, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: testConnection, options: `-c search_path=${schema}`, max: 12 });
  return { pool, async cleanup() {
    await pool.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  } };
}

// Disposable test-only ledger: the production module instantiates the real FeeEngine.
class MemoryLedger {
  constructor(store) { this.store = store; this.attempts = new Map(); }
  async transaction(work) { return work(this.client); }
  async getStore() { return this.store; }
  async start(storeId, key, hash, orderReference) {
    const old = [...this.attempts.values()].find(a => a.store_id === storeId && a.command_key === key);
    if (old) { if (old.request_hash !== hash) throw new FeeError('idempotency_conflict', 'Changed command.', 409); return { store: this.store, attempt: old, created: false }; }
    if (this.store.pending_attempt_id) throw new FeeError('store_busy', 'Unresolved command.', 409);
    assert.equal(this.store.consent_policy_version, POLICY_VERSION);
    for (const key of ['access_verified', 'shopify_verified', 'store_review_approved', 'provider_verified']) assert.equal(this.store[key], true);
    const a = { id: randomUUID(), store_id: storeId, command_key: key, request_hash: hash, order_reference: orderReference, status: 'quoting' };
    this.attempts.set(a.id, a); this.store.pending_attempt_id = a.id; return { store: this.store, attempt: a, created: true };
  }
  async getAttempt(id) { return this.attempts.get(id); }
  async prepare(id, quote, tax, c, cipher, expiry) { if (this.attempts.get(id).status !== 'quoting') return;
    Object.assign(this.attempts.get(id), { quote_id: quote, tax_minor: tax, gross_minor: c.grossMinor,
    fee_minor: c.feeMinor, basis_points: c.basisPoints, payload_ciphertext: cipher, quote_expires_at: expiry, status: 'prepared' }); }
  async claim(id) { const a = this.attempts.get(id); if (!['prepared', 'unknown'].includes(a.status) || a.payment_id) return null;
    const replayed = !!a.first_submit_at; a.status = 'submitting'; a.first_submit_at ??= new Date().toISOString(); return { ...a, replayed }; }
  async submitted(id, paymentId) { const a = this.attempts.get(id); if (a.payment_id && a.payment_id !== paymentId) throw new Error('Double binding'); Object.assign(a, { payment_id: paymentId, status: 'pending', payload_ciphertext: null }); }
  async unknown(id) { this.attempts.get(id).status = 'unknown'; }
  async fail(id, issue) { const a = this.attempts.get(id); Object.assign(a, { status: 'failed', issue, payload_ciphertext: null }); this.store.pending_attempt_id = null; return a; }
  async capture(id) { const a = this.attempts.get(id); if (!a.counted_at) { a.counted_at = new Date().toISOString();
    this.store.lifetime_minor = (BigInt(this.store.lifetime_minor) + BigInt(a.gross_minor)).toString(); this.store.earned_basis_points = Math.min(this.store.earned_basis_points, a.basis_points); } return a; }
  async recordActualFee(id, fee) { this.attempts.get(id).actual_fee_minor = fee; }
  async settle(id, fee) { const a = this.attempts.get(id); Object.assign(a, { status: 'succeeded', actual_fee_minor: fee }); this.store.pending_attempt_id = null; return a; }
  async review(id, issue) { const a = this.attempts.get(id); Object.assign(a, { status: 'review', issue }); this.store.fee_review_required = true; return a; }
  async expirePayload(id) { return this.attempts.get(id); }
}
class NativeFixture extends WhopProvider {
  constructor(env) { super(env); this.native = new FakeProvider(); this.tokenReads = 0; this.productReads = 0; this.paymentReads = [];
    this.productId = 'prod_Fixture'; this.accountId = 'biz_Fixture'; this.taxCodeId = 'ptc_Fixture'; this.inclusive = false; }
  async readProduct() { this.productReads++; return { id: this.productId, accountId: this.accountId, taxCodeId: this.taxCodeId, collectShippingAddress: true }; }
  async verifyToken(token, accountId, location) { this.tokenReads++; assert.equal(token, 'ctok_Fixture'); assert.equal(accountId, this.accountId);
    assert.equal(location.postal_code, '94105'); if (this.invalidToken) throw new FeeError('shopper_token_invalid', 'Not a pending card token.', 409); return { id: token }; }
  async quote(body, key) { const q = await this.native.quote(body, key);
    if (this.inclusive) { q.total = money(BigInt(Math.round(body.variant.initial_price * 100))); q.tax_amount = money(800); Object.assign(this.native.quotes.get(q.id), q); }
    if (this.location) q.located_by = this.location;
    if (this.afterQuote) await this.afterQuote(body, key);
    return q; }
  async createPayment(body, key) { const value = await this.native.createPayment(body, key); value.client_secret = 'SECRET_FIXTURE_3DS'; return value; }
  async payment(id) { this.paymentReads.push({ id, accountId: this.native.payments.get(id)?.account_id }); const value = await this.native.payment(id); return { ...value, client_secret: 'SECRET_FIXTURE_3DS' }; }
  async applicationFee(id) { return this.native.applicationFee(id); }
}
function fixture(extraEnv = {}, extraDeps = {}, isolatedIdentity = false) {
  const storeId=randomUUID();
  const env = { ...live, ...extraEnv }, row = { id: storeId, owner_id: randomUUID(), name: 'Fixture Store',
    shop_domain: isolatedIdentity ? `fixture-${storeId}.myshopify.com` : 'fixture.myshopify.com', country: 'US', plan: 'standard', consent: true };
  const binding = { storeId: row.id, ownerId: row.owner_id, shopDomain: row.shop_domain, shopId: 'gid://shopify/Shop/123', accountId: isolatedIdentity ? `biz_${storeId.replaceAll('-','')}` : 'biz_Fixture',
    parentAccountId: parent, email: 'merchant@example.test', registeredCountry: 'US', expiresAt: Date.now() + 600000 };
  const reviewed = { id: randomUUID(), store_id: row.id, owner_id: row.owner_id, shop_domain: row.shop_domain, shop_id: binding.shopId,
    account_id: binding.accountId, product_id: 'prod_Fixture', tax_code_id: 'ptc_Fixture', tax_mode: 'exclusive', allowed_variants: ['gid://shopify/ProductVariant/1'],
    shipping_resource_id: randomUUID(), shipping_version: 1, expires_at: new Date(Date.now() + 600000).toISOString(), approved_by: randomUUID(), enabled: true };
  const shipping = { id: reviewed.shipping_resource_id, store_id: row.id, kind: 'shipping', version: 1, status: 'configured',
    config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '500', freeOverMinor: '20000' }] } };
  const node = { __typename: 'ProductVariant', id: reviewed.allowed_variants[0], price: '100.00', taxable: true, requiresComponents: false,
    inventoryItem: { requiresShipping: true }, product: { id: 'gid://shopify/Product/1', title: 'Physical fixture', status: 'ACTIVE', requiresSellingPlan: false, sellingPlanGroups: { nodes: [] } } };
  const shop = { id: binding.shopId, myshopifyDomain: row.shop_domain, currencyCode: 'USD', taxesIncluded: false, taxShipping: true };
  const ledger = new MemoryLedger({ id: row.id, merchant_id: row.owner_id, shop_domain: row.shop_domain, login_email: binding.email, country: 'US',
    account_id: binding.accountId, product_id: reviewed.product_id, lifetime_minor: '4995000', earned_basis_points: 280, pending_attempt_id: null, fee_review_required: false });
  const state = { checkouts: new Map(), sql: [], nativeReads: 0, authority: 0, asserts: 0, schema: true, consentId: randomUUID() };
  const clone = value => structuredClone(value);
  const pool = { async query(sql, values = []) {
    state.sql.push({ sql, values: clone(values) });
    if (sql.includes('to_regclass')) return { rows: [{ migrations: 'migrations', reviews: state.schema && 'reviews', checkouts: state.schema && 'checkouts', limits: state.schema && 'limits', stores: 'stores', attempts: 'attempts' }] };
    if (sql.startsWith('SELECT version')) return { rows: state.schema ? [{ version: 6 }] : [] };
    if (sql.startsWith('SELECT name FROM mulch_app_stores')) return { rows: [{ name: row.name }] };
    if (sql.startsWith('SELECT * FROM mulch_shopper_checkouts')) {
      const found = values.length > 1 && sql.includes('request_id') ? [...state.checkouts.values()].find(c => c.store_id === values[0] && c.request_id === values[1]) : state.checkouts.get(values[0]);
      return { rows: found ? [clone(found)] : [] };
    }
    if (sql.startsWith('INSERT INTO mulch_shopper_checkouts')) {
      const keys = sql.match(/checkouts\(([^)]+)\)/)[1].split(','); const saved = Object.fromEntries(keys.map((key, i) => [key, key === 'summary' ? JSON.parse(values[i]) : values[i]])); state.checkouts.set(saved.id, saved); return { rows: [] };
    }
    if (sql.startsWith('UPDATE mulch_shopper_checkouts')) {
      const saved = state.checkouts.get(values[0]);
      if (sql.includes('engine_input_ciphertext')) Object.assign(saved, { engine_input_ciphertext: values[1], command_hash: values[2] });
      else saved.action_ciphertext = values[1]; return { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM mulch_fee_attempts')) return { rows: [...ledger.attempts.values()].filter(a => a.store_id === values[0] && a.command_key === values[1]).map(clone) };
    if (sql.startsWith('SELECT * FROM mulch_app_resources')) return { rows: [clone(shipping)] };
    if (sql.startsWith('SELECT id FROM mulch_app_consents')) return { rows: row.consent ? [{ id: state.consentId }] : [] };
    if (sql.startsWith('SELECT * FROM mulch_fee_stores')) return { rows: [ledger.store] };
    if (sql.startsWith('UPDATE mulch_fee_stores')) Object.assign(ledger.store, { account_id: values[1], product_id: values[2], access_verified: true, shopify_verified: true,
      store_review_approved: true, provider_verified: true, consent_reference: values[3], consent_policy_version: values[4] });
    return { rows: [] };
  }, async connect() { return { query: pool.query, release() {} }; } };
  ledger.client = pool;
  const models = { fees: { repository: ledger }, async storeRow() { return clone(row); } };
  const native = { shop: row.shop_domain, shopId: binding.shopId, deadline: Date.now() + 600000, async read(query) {
    state.nativeReads++; assert.equal(query, SHOPPER_CART_QUERY); return { shop: clone(shop), nodes: [clone(node)] }; } };
  const authority = { async withStore(storeId, work) { state.authority++; assert.equal(storeId, row.id); if (state.noAuthority) throw new Error('Owner lease unavailable');
    const context = { row: clone(row), user: { id: row.owner_id }, binding: clone(binding), native, async assertCurrent() {
      state.asserts++; if (state.assertFailure) throw new FeeError('binding_changed', 'Authority changed.', 409);
      return { row: clone(row), user: { id: row.owner_id }, binding: clone(binding), native };
    } }; return work(context); } };
  const review = { async current() { return clone(reviewed); }, async verify(r, c, b) { if (!reviewed.enabled || reviewed.account_id !== b.accountId) throw new FeeError('review_required', 'Review revoked.', 409);
    return { approved: true, storeId: r.id, ownerId: r.owner_id, shopId: b.shopId, accountId: b.accountId, productId: c.productId, reference: `shopper-review:${reviewed.id}`, expiresAt: reviewed.expires_at }; } };
  const provider = new NativeFixture(env);
  provider.accountId=binding.accountId;
  const deps = { pool, models, authority, review, provider, env, ...extraDeps };
  const checkout = createShopperCheckout(deps);
  const input = { requestId: randomUUID(), items: [{ variantId: node.id, quantity: 1 }], billing: { email: 'BUYER_PRIVATE@example.test', name: 'Buyer Private Name',
    address: { country: 'US', state: 'CA', postal_code: '94105', city: 'San Francisco', line1: '99 Private Buyer Street' } },
    shippingAddress: { country: 'US', state: 'CA', postal_code: '94105', city: 'San Francisco', line1: '99 Private Buyer Street' } };
  return { ...deps, deps, checkout, input, row, binding, reviewed, shipping, node, shop, ledger, state };
}
const paid = f => f.checkout.create(f.row.id, f.input).then(created => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }));

function scopedPolicy(f, scopes = ['one_time'], limits = null) {
  const state = { revoked:false, assertions:[], reservations:[] };
  const assertAllowed = async input => {
    state.assertions.push(input);
    if (state.revoked || input.storeId !== f.row.id || !scopes.includes(input.operation)
      || input.operation === 'retention' && !scopes.includes('subscription')) {
      throw new FeeError('merchant_payment_not_authorized','This merchant operation is not approved.',409);
    }
    if (limits && !state.reservations.some(r=>r.attemptId===input.attemptId)) {
      const used=state.reservations.reduce((sum,r)=>sum+BigInt(r.grossMinor),0n);
      if (state.reservations.length>=limits.maxPayments || used+BigInt(input.grossMinor ?? '0')>BigInt(limits.maxGrossMinor)) {
        throw new FeeError('payment_authorization_budget_exhausted','Approved payment limit exhausted.',409);
      }
    }
    if (input.ownerId) assert.equal(input.ownerId,f.row.owner_id);
    if (input.accountId) assert.equal(input.accountId,f.binding.accountId);
  };
  f.ledger.paymentAuthorization = {assertAllowed,async withPayment(input,work) {
    await assertAllowed(input); state.reservations.push(input); return work();
  }};
  return state;
}

test('shared per-merchant policy denies an unapproved store before native quote and public availability', async () => {
  const f = fixture(), policy = scopedPolicy(f); policy.revoked = true;
  assert.equal((await f.checkout.storeInfo(f.row.id)).paymentsEnabled,false);
  await assert.rejects(()=>f.checkout.create(f.row.id,f.input),e=>e.code==='merchant_payment_not_authorized');
  assert.equal(f.provider.native.quoteCalls.length,0); assert.equal(f.provider.native.chargeCount,0);
});

test('two unrelated merchants share production code but cannot use each other’s activation', async () => {
  const a=fixture(),b=fixture(); const policy=scopedPolicy(a);
  b.ledger.paymentAuthorization=a.ledger.paymentAuthorization;
  assert.equal((await a.checkout.storeInfo(a.row.id)).paymentsEnabled,true);
  assert.equal((await b.checkout.storeInfo(b.row.id)).paymentsEnabled,false);
  await assert.rejects(()=>b.checkout.create(b.row.id,b.input),e=>e.code==='merchant_payment_not_authorized');
  assert.equal(b.provider.native.quoteCalls.length,0); assert.ok(policy.assertions.length>=3);
});

test('one-time grant cannot create a subscription cart or subscription quote', async () => {
  const f=fixture();scopedPolicy(f);
  await assert.rejects(()=>f.checkout.createForSubscription(f.row.id,f.input),e=>e.code==='merchant_payment_not_authorized');
  await assert.rejects(()=>f.checkout.quoteForSubscription(f.row.id,f.input),e=>e.code==='merchant_payment_not_authorized');
  assert.equal(f.provider.native.quoteCalls.length,0);assert.equal(f.ledger.attempts.size,0);
});

test('subscription grant succeeds for private lifecycle quote with exact shop and product binding', async () => {
  const f=fixture(), policy=scopedPolicy(f,['subscription']);
  const quoted=await f.checkout.quoteForSubscription(f.row.id,f.input);
  assert.equal(quoted.nativeQuoteVerified,true);assert.equal(quoted.chargePerformed,false);
  assert.equal(quoted.grossMinor,'11340');assert.equal(f.provider.native.chargeCount,0);
  assert.ok(policy.assertions.length>=2);
  assert.ok(policy.assertions.every(a=>a.shopId===f.binding.shopId && a.productId===f.reviewed.product_id && a.operation==='subscription'));
});

test('exact full tax-inclusive amount is reserved for the original fee attempt before native payment', async () => {
  const f=fixture(),policy=scopedPolicy(f);const result=await paid(f);
  assert.equal(result.status,'succeeded');assert.equal(policy.reservations.length,1);
  const saved=[...f.ledger.attempts.values()][0], reservation=policy.reservations[0];
  assert.equal(reservation.attemptId,saved.id);assert.equal(reservation.grossMinor,'11340');
  assert.equal(reservation.operation,'one_time');assert.equal(reservation.reviewId,f.reviewed.id);
  assert.equal(f.provider.native.chargeCount,1);assert.equal(saved.fee_minor,'170');
});

test('an exact-cap one-payment grant survives nested POST guards using only its original reservation',async()=>{
  const f=fixture(),policy=scopedPolicy(f,['one_time'],{maxGrossMinor:'11340',maxPayments:1});
  const result=await paid(f);assert.equal(result.status,'succeeded');
  assert.equal(policy.reservations.length,1);assert.equal(f.provider.native.chargeCount,1);
  const original=policy.reservations[0];
  assert.ok(policy.assertions.some(input=>input.attemptId===original.attemptId && input.grossMinor===original.grossMinor));
  assert.equal((await f.checkout.storeInfo(f.row.id)).paymentsEnabled,false);
});

test('scoped-only verification transport is not configured without a shared reservation policy',()=>{
  const f=fixture({MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED:'yes',TAX_INCLUSIVE_SANDBOX_VERIFIED:undefined,
    ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:undefined,BUYER_FEES_DISABLED_VERIFIED:undefined});
  assert.equal(f.checkout.configured,false);scopedPolicy(f);
  assert.equal(createShopperCheckout(f.deps).configured,true);
  assert.equal(f.provider.native.chargeCount,0);
});

test('grant revoked after native quote cannot save or charge a new checkout', async () => {
  const f=fixture(),policy=scopedPolicy(f);f.provider.afterQuote=()=>{policy.revoked=true;};
  await assert.rejects(()=>f.checkout.create(f.row.id,f.input),e=>e.code==='merchant_payment_not_authorized');
  assert.equal(f.state.checkouts.size,0);assert.equal(f.provider.native.chargeCount,0);
});

test('revocation cannot prevent original captured-payment reads or create another reservation', async () => {
  const f=fixture(),policy=scopedPolicy(f),created=await f.checkout.create(f.row.id,f.input);
  await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'});
  policy.revoked=true;const assertions=policy.assertions.length;
  assert.equal((await f.checkout.get(created.id,created.token)).status,'succeeded');
  assert.equal(policy.assertions.length,assertions);assert.equal(policy.reservations.length,1);
  assert.equal(f.provider.native.chargeCount,1);
});

test('create -> capability -> actual shared engine -> verified gross and native collected fee, no merchant session or buyer surcharge', async () => {
  const f = fixture(), created = await f.checkout.create(f.row.id, f.input);
  assert.equal(created.summary.priceMinor, '10500'); assert.equal(created.summary.grossMinor, '11340'); assert.equal(created.summary.taxMinor, '840');
  assert.equal(created.summary.addedBuyerFeeMinor, '0'); assert.equal(created.summary.inventoryReserved, false);
  assert.equal(created.checkoutUrl, `${live.APP_ORIGIN}/checkout/shopper/${created.id}#token=${created.token}`);
  const initialReads = f.state.nativeReads + f.state.asserts;
  const result = await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' });
  // Real authority assertCurrent adds one scoped native identity read per assertion.
  const reads = f.state.nativeReads + f.state.asserts - initialReads;
  assert.equal(reads, 10);
  assert.ok(reads <= 16);
  assert.equal(result.status, 'succeeded'); const a = [...f.ledger.attempts.values()][0];
  assert.equal(a.gross_minor, '11340'); assert.equal(a.tax_minor, '840'); assert.equal(a.fee_minor, '170'); assert.equal(a.actual_fee_minor, '170');
  assert.equal(a.basis_points, 150); assert.equal(f.ledger.store.lifetime_minor, '5006340'); assert.equal(f.ledger.store.earned_basis_points, 150);
  assert.equal(f.provider.native.chargeCount, 1); assert.equal(f.provider.tokenReads, 1);
  const commands = f.provider.native.quoteCalls.slice(1);
  assert.equal(commands[0].key, `${a.id}-quote-base`); assert.equal(commands[1].key, `${a.id}-quote-fee`);
  assert.equal(f.provider.native.paymentCalls[0].key, `mulch-payment-${a.id}`);
  assert.equal(f.provider.native.paymentCalls[0].body.return_url, created.checkoutUrl);
  assert.equal(a.command_key, `mulch-checkout-${created.id}`); assert.equal(a.order_reference, `mulch-checkout:${created.id}`);
  assert.equal(f.provider.native.accountCalls.length, 0); assert.ok(f.state.authority >= 2);
  const persisted = JSON.stringify([...f.state.checkouts.values()]) + JSON.stringify([...f.ledger.attempts.values()]);
  for (const secret of ['BUYER_PRIVATE', 'buyer_private', 'Buyer Private Name', '99 Private Buyer Street', 'ctok_Fixture', 'SECRET_FIXTURE_3DS', created.token]) assert.equal(persisted.includes(secret), false, secret);
  assert.equal(JSON.stringify(result).includes('biz_'), false);
  assert.ok(f.state.sql.filter(q => q.sql.startsWith('UPDATE mulch_fee_stores')).every(q => !/(lifetime_minor|earned_basis_points|pending_attempt_id|fee_review_required)=/.test(q.sql)));
});

test('submitted payment queues completion by original checkout ID; status GET creates no order or additional payment', async () => {
  const queued = []; let orders = 0;
  const f = fixture({}, { completion: { async enqueueCheckout(id) { queued.push(id); } },
    orderWriteback: { async complete() { orders++; return { state: 'recorded' }; } } });
  const created = await f.checkout.create(f.row.id, f.input);
  await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' });
  await f.checkout.get(created.id, created.token);
  assert.ok(queued.length >= 2); assert.ok(queued.every(id => id === created.id));
  assert.equal(orders, 0); assert.equal(f.provider.native.chargeCount, 1);
});

test('a completion-queue outage does not turn a captured payment into a false failure or repeat the charge', async () => {
  const f = fixture({}, { completion: { async enqueueCheckout() { throw new Error('PRIVATE_QUEUE_FAILURE'); } } });
  const result = await paid(f);
  assert.equal(result.status, 'succeeded'); assert.equal(f.provider.native.chargeCount, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_QUEUE_FAILURE/);
});

test('trusted completion refreshes only original payment and records its order without buyer session or current catalog lease', async () => {
  const completed = [];
  const f = fixture({}, { orderWriteback: { async complete(id) { completed.push(id); return { state: 'recorded' }; } } });
  const result = await paid(f), a = [...f.ledger.attempts.values()][0];
  const before = { reads: f.state.nativeReads, tokens: f.provider.tokenReads, quotes: f.provider.native.quoteCalls.length };
  f.state.noAuthority = true; f.node.price = '999.00'; f.reviewed.enabled = false;
  const job = { id: 'internal-synthetic', source: 'internal', type: 'mulch.checkout.reconcile', checkoutId: result.id,
    attemptId: a.id, storeId: f.row.id, accountId: f.binding.accountId, paymentId: a.payment_id };
  assert.deepEqual(await f.checkout.reconcileCompletion(job), { paymentStatus: 'succeeded', orderState: 'recorded', retry: false });
  assert.deepEqual(completed, [result.id]); assert.equal(f.provider.native.chargeCount, 1);
  assert.equal(f.state.nativeReads, before.reads); assert.equal(f.provider.tokenReads, before.tokens);
  assert.equal(f.provider.native.quoteCalls.length, before.quotes);
  for (const changed of [{ accountId: 'biz_Foreign' }, { paymentId: 'pay_Foreign' }, { attemptId: randomUUID() }, { storeId: randomUUID() }]) {
    await assert.rejects(() => f.checkout.reconcileCompletion({ ...job, ...changed }), error => error.code === 'shopper_checkout_changed');
  }
  assert.equal(completed.length, 1);
});

test('unpaid original payment never invokes order creation; fee collection can be pending independently from paid order recording', async () => {
  let orders = 0;
  const f = fixture({}, { orderWriteback: { async complete() { orders++; return { state: 'recorded' }; } } });
  f.provider.native.pending = true;
  const result = await paid(f), a = [...f.ledger.attempts.values()][0];
  const job = { id: 'internal-synthetic', source: 'internal', type: 'mulch.checkout.reconcile', checkoutId: result.id,
    attemptId: a.id, storeId: f.row.id, accountId: f.binding.accountId, paymentId: a.payment_id };
  const waiting = await f.checkout.reconcileCompletion(job);
  assert.equal(waiting.paymentStatus, 'pending'); assert.equal(waiting.orderState, 'not_required'); assert.equal(orders, 0);
  const native = f.provider.native.payments.get(a.payment_id); native.status = 'paid'; native.paid_at = new Date().toISOString();
  f.provider.native.feePending = true;
  const captured = await f.checkout.reconcileCompletion(job);
  assert.equal(captured.paymentStatus, 'pending'); assert.equal(captured.orderState, 'recorded'); assert.equal(captured.retry, true);
  assert.equal(orders, 1); assert.equal(f.provider.native.chargeCount, 1); assert.equal(a.actual_fee_minor, undefined);
});

test('idempotent create uses original encrypted cart and performs no requote or owner/native refresh; changed body conflicts', async () => {
  const f = fixture(), one = await f.checkout.create(f.row.id, f.input); const before = f.provider.native.quoteCalls.length, reads = f.state.nativeReads;
  f.node.price = '999.00'; f.state.noAuthority = true;
  const two = await f.checkout.create(f.row.id, f.input); assert.deepEqual(two, one); assert.equal(f.provider.native.quoteCalls.length, before); assert.equal(f.state.nativeReads, reads);
  await assert.rejects(() => f.checkout.create(f.row.id, { ...f.input, billing: { ...f.input.billing, name: 'Changed Buyer' } }), e => e.code === 'shopper_request_conflict');
});

test('strict shopper input rejects browser money, fee/readiness/account/product fields, duplicate variants and all discounts before native I/O', async () => {
  const f = fixture(); for (const key of ['priceMinor', 'grossMinor', 'taxMinor', 'accountId', 'productId', 'feeMinor', 'readyForPayments', 'basisPoints', 'orderAddressVersion', 'config'])
    await assert.rejects(() => f.checkout.create(f.row.id, { ...f.input, [key]: 100 }), e => e.code === 'unknown_field');
  await assert.rejects(() => f.checkout.create(f.row.id, { ...f.input, discountCode: 'FAKE' }), e => e.code === 'shopper_discount_unsupported');
  await assert.rejects(() => f.checkout.create(f.row.id, { ...f.input, items: [f.input.items[0], f.input.items[0]] }));
  assert.equal(f.state.authority, 0); assert.equal(f.provider.native.quoteCalls.length, 0);
});

test('initial scope rejects untaxable, virtual, bundle, subscription, inactive, unreviewed and non-USD carts', async () => {
  for (const mutation of [f => { f.node.taxable = false; }, f => { f.node.inventoryItem.requiresShipping = false; }, f => { f.node.requiresComponents = true; },
    f => { f.node.product.requiresSellingPlan = true; }, f => { f.node.product.sellingPlanGroups.nodes = [{ id: 'gid://shopify/SellingPlanGroup/1' }]; },
    f => { f.node.product.status = 'DRAFT'; }, f => { f.input.items[0].variantId = 'gid://shopify/ProductVariant/2'; }, f => { f.shop.currencyCode = 'EUR'; },
    f => { delete f.input.shippingAddress; }, f => { f.shipping.version = 2; }, f => { f.shop.taxShipping = false; }]) {
    const f = fixture(); mutation(f); await assert.rejects(() => f.checkout.create(f.row.id, f.input)); assert.equal(f.provider.native.chargeCount, 0); assert.equal(f.provider.native.quoteCalls.length, 0);
  }
});

test('native inclusive tax is preserved exactly and free shipping uses exact cents', async () => {
  const f = fixture(); f.shop.taxesIncluded = true; f.reviewed.tax_mode = 'inclusive'; f.provider.inclusive = true;
  const created = await f.checkout.create(f.row.id, f.input); assert.equal(created.summary.grossMinor, '10500'); assert.equal(created.summary.taxMinor, '800');
  const result = await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }); assert.equal(result.status, 'succeeded');
  assert.equal([...f.ledger.attempts.values()][0].gross_minor, '10500'); assert.equal([...f.ledger.attempts.values()][0].fee_minor, '158');
  const free = fixture(); free.input.items[0].quantity = 2; const basket = await free.checkout.create(free.row.id, free.input); assert.equal(basket.summary.shippingMinor, '0'); assert.equal(basket.summary.goodsMinor, '20000');
});

test('missing configuration/gates/schema fail closed and normal construction needs no Vault or missing tables', async () => {
  for (const change of [{ MULCH_SHOPPER_CHECKOUT_ENABLED: 'no' }, { MULCH_TRANSACTION_FEES_ENABLED: 'no' }, { WHOP_API_KEY: '' },
    { PAYLOAD_ENCRYPTION_KEY: '0'.repeat(64) }, { PAYLOAD_ENCRYPTION_KEY: 'broken' }, { WHOP_API_KEY: live.MULCH_BILLING_API_KEY },
    { WHOP_API_KEY: live.MULCH_MERCHANT_WHOP_API_KEY }, ...['LIVE_PAYMENT_ACTIVATION_APPROVED', 'TAX_INCLUSIVE_SANDBOX_VERIFIED', 'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE', 'BUYER_FEES_DISABLED_VERIFIED'].map(key => ({ [key]: 'false' }))]) {
    const f = fixture(change); assert.equal(f.state.sql.length, 0); await assert.rejects(() => f.checkout.create(f.row.id, f.input), e => e.code === 'shopper_checkout_unavailable');
    assert.equal(f.state.nativeReads, 0); assert.equal(f.provider.native.quoteCalls.length, 0);
  }
  const f = fixture(); f.state.schema = false; assert.equal(await schemaReady(f.pool), false);
  await assert.rejects(() => f.checkout.create(f.row.id, f.input), e => e.code === 'shopper_checkout_unavailable'); assert.equal(f.state.authority, 0);
  const info = await f.checkout.storeInfo(f.row.id); assert.equal(info.schemaReady, false); assert.equal(info.paymentsEnabled, false); assert.equal(info.accountId, undefined);
});

test('changed account/product/catalog/shipping/review before pay fails before engine quote or payment POST', async () => {
  for (const mutation of [f => { f.binding.accountId = 'biz_Foreign'; }, f => { f.provider.productId = 'prod_Foreign'; }, f => { f.provider.accountId = 'biz_Foreign'; },
    f => { f.node.price = '101.00'; }, f => { f.shipping.config.zones[0].rateMinor = '999'; }, f => { f.reviewed.enabled = false; }, f => { f.row.consent = false; }]) {
    const f = fixture(), created = await f.checkout.create(f.row.id, f.input); const quotes = f.provider.native.quoteCalls.length; mutation(f);
    await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' })); assert.equal(f.provider.native.quoteCalls.length, quotes); assert.equal(f.provider.native.chargeCount, 0);
  }
});

test('native previews and double tax fail closed; cart/review mutation during quote prevents charge', async () => {
  for (const location of ['ip_address', 'presentment_country', null]) { const f = fixture(); f.provider.location = location ?? 'unknown';
    await assert.rejects(() => f.checkout.create(f.row.id, f.input), e => e.code === 'shopper_location_unverified'); assert.equal(f.state.checkouts.size, 0); }
  for (const mutation of [f => { f.node.price = '999.00'; }, f => { f.reviewed.enabled = false; }, f => { f.provider.mode = 'sandbox'; }]) {
    const f = fixture(), created = await f.checkout.create(f.row.id, f.input); f.provider.afterQuote = () => mutation(f);
    await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' })); assert.equal(f.provider.native.chargeCount, 0);
  }
  const f = fixture(); f.shop.taxesIncluded = true; f.reviewed.tax_mode = 'inclusive'; // Transport still returns exclusive total.
  await assert.rejects(() => f.checkout.create(f.row.id, f.input)); assert.equal(f.state.checkouts.size, 0);
});

test('lost payment response retries only the original engine payload/key without re-verifying consumed token or creating another charge', async () => {
  const f = fixture(), created = await f.checkout.create(f.row.id, f.input); f.provider.native.failOnce = true;
  await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }), e => e.code === 'provider_outcome_unknown');
  const a = [...f.ledger.attempts.values()][0]; assert.equal(a.status, 'unknown'); assert.equal(f.ledger.store.pending_attempt_id, a.id);
  assert.equal(f.provider.tokenReads, 1); f.provider.invalidToken = true;
  const quoteCount = f.provider.native.quoteCalls.length;
  const recovered = await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }); assert.equal(recovered.status, 'succeeded');
  assert.equal(f.provider.tokenReads, 1); assert.equal(f.provider.native.quoteCalls.length, quoteCount); assert.equal(f.provider.native.chargeCount, 1); assert.equal(f.ledger.attempts.size, 1);
  assert.deepEqual(f.provider.native.paymentCalls[0], f.provider.native.paymentCalls[1]);
  await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Changed' }), e => e.code === 'shopper_checkout_changed');
});

test('3DS action secret is capability-scoped and saved only encrypted from the same verified payment', async () => {
  const f = fixture(); f.provider.native.pending = true; const created = await f.checkout.create(f.row.id, f.input);
  const result = await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }); assert.equal(result.status, 'pending'); assert.deepEqual(result.action, { clientSecret: 'SECRET_FIXTURE_3DS' });
  const reads = f.provider.paymentReads.length; await assert.rejects(() => f.checkout.get(created.id, 'x'.repeat(43)), e => e.code === 'not_found'); assert.equal(f.provider.paymentReads.length, reads);
  assert.equal(JSON.stringify([...f.state.checkouts.values()]).includes('SECRET_FIXTURE_3DS'), false);
  const state = await f.checkout.get(created.id, created.token); assert.equal(state.action.clientSecret, 'SECRET_FIXTURE_3DS'); assert.equal(state.payment, undefined);
});

test('buyer status reconciles only original payment/account with no POST, fresh cart, token verification or owner lease', async t => {
  const f = fixture(); f.provider.native.feePending = true; const created = await f.checkout.create(f.row.id, f.input);
  const initial = await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }); assert.equal(initial.status, 'pending');
  const future = Date.now() + 16 * 60000; t.mock.method(Date, 'now', () => future);
  // Immutable cart expiry and owner/native leases are now past, but buyer capability remains valid.
  f.state.noAuthority = true; f.node.price = '999.00'; f.reviewed.enabled = false; f.provider.native.feePending = false;
  const before = { posts: f.provider.native.paymentCalls.length, quotes: f.provider.native.quoteCalls.length, tokens: f.provider.tokenReads, owners: f.state.authority };
  const result = await f.checkout.get(created.id, created.token); assert.equal(result.status, 'succeeded');
  assert.deepEqual({ posts: f.provider.native.paymentCalls.length, quotes: f.provider.native.quoteCalls.length, tokens: f.provider.tokenReads, owners: f.state.authority }, before);
  assert.equal(f.provider.paymentReads.at(-1).accountId, f.binding.accountId);
  assert.equal(f.ledger.store.lifetime_minor, '5006340');
});

test('fee discrepancy remains review; foreign provider payment never provides an action secret or success', async () => {
  const f = fixture(); f.provider.native.feeDifference = -1n; assert.equal((await paid(f)).status, 'review'); assert.equal(f.ledger.store.fee_review_required, true);
  const foreign = fixture(); foreign.provider.native.pending = true; const created = await foreign.checkout.create(foreign.row.id, foreign.input);
  await foreign.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }); const a = [...foreign.ledger.attempts.values()][0];
  foreign.nativePayment = foreign.provider.native.payments.get(a.payment_id); foreign.nativePayment.account_id = 'biz_Foreign';
  const result = await foreign.checkout.get(created.id, created.token); assert.equal(result.status, 'review'); assert.equal(result.action, undefined);
});

test('same immutable checkout exposes exact internal merchant bridge shape only for its durable owner', async () => {
  const f = fixture(), created = await f.checkout.create(f.row.id, f.input);
  const resolved = await f.checkout.checkoutAdapter.resolve({ user: { id: f.row.owner_id } }, f.row, created.id);
  assert.equal(resolved.id, created.id); assert.equal(resolved.priceMinor, '10500'); assert.equal(resolved.grossMinor, '11340'); assert.equal(resolved.reviewId, undefined);
  await assert.rejects(() => f.checkout.checkoutAdapter.resolve({ user: { id: randomUUID() } }, f.row, created.id));
});

test('internal merchant bridge delegates to the same HMAC command and never returns buyer secrets', async () => {
  const f = fixture(); f.provider.native.pending = true; const created = await f.checkout.create(f.row.id, f.input);
  const input = { checkoutId: created.id, confirmationToken: 'ctok_Fixture' };
  const internal = await f.checkout.chargeForMerchant({ user: { id: f.row.owner_id } }, f.row, input);
  assert.equal(internal.status, 'pending'); assert.equal(internal.action, undefined); assert.equal(JSON.stringify(internal).includes('SECRET_FIXTURE_3DS'), false);
  const buyer = await f.checkout.pay(created.id, created.token, { confirmationToken: input.confirmationToken });
  assert.equal(buyer.action.clientSecret, 'SECRET_FIXTURE_3DS'); assert.equal(f.provider.native.chargeCount, 1); assert.equal(f.ledger.attempts.size, 1);
  await assert.rejects(() => f.checkout.chargeForMerchant({ user: { id: randomUUID() } }, f.row, input));
});

test('configured public store advertises availability, not account/readiness evidence; invalid token is refused before first engine quote', async () => {
  const f = fixture(); const info = await f.checkout.storeInfo(f.row.id); assert.equal(info.paymentsEnabled, true); assert.equal(info.accountId, undefined);
  const created = await f.checkout.create(f.row.id, f.input); f.provider.invalidToken = true; const before = f.provider.native.quoteCalls.length;
  await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }), e => e.code === 'shopper_token_invalid');
  assert.equal(f.provider.native.quoteCalls.length, before); assert.equal(f.provider.native.chargeCount, 0); assert.equal(f.ledger.attempts.size, 0);
  assert.equal(f.state.checkouts.get(created.id).engine_input_ciphertext, undefined);
  assert.equal(f.state.checkouts.get(created.id).command_hash, undefined);
  f.provider.invalidToken = false;
  assert.equal((await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' })).status, 'succeeded');
  assert.equal(f.provider.native.paymentCalls.length, 1); assert.equal(f.ledger.attempts.size, 1);
});

// The real native proof validator, fed only synthetic account-scoped reads. These
// fixtures are not live-success evidence and never call any provider transport.
function tokenProofFixture(f, afterVerify) {
  const values = new Map(), reads = [];
  const add = (token, changes = {}) => {
    const value = { id: token, object: 'confirmation_token', status: 'pending',
      expires_at: new Date(Date.now() + 300000).toISOString(),
      payment_method_preview: { type: 'card', category: 'card' }, billing_address: structuredClone(f.input.billing.address), ...changes };
    values.set(token, value); return value;
  };
  f.provider.verifyToken = async (token, accountId, billing, deadline) => {
    f.provider.tokenReads++;
    const proof = await ShopperWhopProvider.prototype.verifyToken.call({ async shopperRead(path, until) {
      assert.equal(path, `/confirmation_tokens/${token}?account_id=${f.binding.accountId}`);
      assert.equal(accountId, f.binding.accountId); assert.equal(until, deadline); assert.ok(until > Date.now());
      reads.push(token);
      if (!values.has(token)) throw new FeeError('shopper_provider_unavailable', 'Synthetic foreign-account 404.', 503);
      return structuredClone(values.get(token));
    } }, token, accountId, billing, deadline);
    if (afterVerify) await afterVerify(token, proof);
    return proof;
  };
  return { values, reads, add };
}
function serializedCheckoutFixture(f, beforeLock) {
  let tail = Promise.resolve();
  f.pool.connect = async () => {
    let unlock;
    return { async query(sql, values) {
      if (sql.startsWith('SELECT * FROM mulch_shopper_checkouts') && sql.endsWith('FOR UPDATE')) {
        const previous = tail; tail = new Promise(resolve => { unlock = resolve; });
        await previous;
        if (beforeLock) await beforeLock();
      }
      try { return await f.pool.query(sql, values); }
      finally { if (sql === 'COMMIT' || sql === 'ROLLBACK') { unlock?.(); unlock = undefined; } }
    }, release() { unlock?.(); } };
  };
}
function verifiedPair() {
  let verified = 0, release;
  const both = new Promise(resolve => { release = resolve; });
  return async () => { if (++verified === 2) release(); await both; };
}
function commandFixture(f, created, credential) {
  const row = f.state.checkouts.get(created.id), snapshot = openOrderSnapshot(row, f.env.PAYLOAD_ENCRYPTION_KEY);
  const intent = { credential, orderReference: `mulch-checkout:${row.id}`, priceMinor: snapshot.cart.priceMinor,
    expectedGrossMinor: snapshot.cart.grossMinor, expectedTaxMinor: snapshot.cart.taxMinor, taxTreatment: snapshot.cart.overrideTaxType,
    billingAddress: snapshot.cart.billingAddress, shippingAddress: snapshot.cart.shippingAddress };
  row.command_hash = snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY, 'engine-command', intent);
  row.engine_input_ciphertext = new Vault(f.env.PAYLOAD_ENCRYPTION_KEY).seal(intent, `mulch-shopper-command:${row.id}`);
  return row; // Synthetic historical seed only; no production repair is permitted.
}
function openedCommand(f, row) {
  return new Vault(f.env.PAYLOAD_ENCRYPTION_KEY).open(row.engine_input_ciphertext, `mulch-shopper-command:${row.id}`);
}

test('fresh refused, expired, foreign and full-billing-mismatched tokens allow a corrected token on the original unsealed cart', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider network calls are allowed'));
  const cases = [
    { name: 'refused', changes: { status: 'used' }, code: 'shopper_token_invalid' },
    { name: 'expired', changes: { expires_at: new Date(Date.now() - 1000).toISOString() }, code: 'shopper_token_invalid' },
    { name: 'foreign', foreign: true, code: 'shopper_provider_unavailable' },
    ...['country', 'state', 'postal_code', 'city', 'line1', 'line2'].map(field => ({ name: `billing ${field}`, field, code: 'shopper_token_location_mismatch' }))
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const f = fixture({}, {}, true), policy = scopedPolicy(f), tokens = tokenProofFixture(f);
    const created = await f.checkout.create(f.row.id, f.input), original = structuredClone(f.state.checkouts.get(created.id));
    if (!item.foreign) {
      const refused = tokens.add('ctok_Refused', item.changes);
      if (item.field) refused.billing_address[item.field] = 'Different';
    }
    tokens.add('ctok_Corrected');
    const quotes = f.provider.native.quoteCalls.length;
    await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Refused' }), { code: item.code });
    assert.deepEqual(f.state.checkouts.get(created.id), original);
    assert.equal(f.state.sql.filter(q => q.sql.startsWith('UPDATE mulch_shopper_checkouts')).length, 0);
    assert.equal(f.ledger.attempts.size, 0); assert.equal(policy.reservations.length, 0);
    assert.equal(f.provider.native.quoteCalls.length, quotes); assert.equal(f.provider.native.paymentCalls.length, 0);
    assert.deepEqual(await f.checkout.create(f.row.id, f.input), created);
    const result = await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Corrected' });
    assert.equal(result.id, created.id); assert.equal(result.status, 'succeeded');
    const sealed = f.state.checkouts.get(created.id), command = openedCommand(f, sealed);
    assert.equal(command.credential, 'ctok_Corrected'); assert.equal(sealed.snapshot_ciphertext, original.snapshot_ciphertext);
    assert.equal(sealed.command_hash, snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY, 'engine-command', command));
    assert.equal(f.state.sql.filter(q => q.sql.includes('SET engine_input_ciphertext')).length, 1);
    assert.equal(f.ledger.attempts.size, 1); assert.equal(policy.reservations.length, 1);
    assert.equal(f.provider.native.paymentCalls.length, 1); assert.equal(f.provider.native.chargeCount, 1);
    tokens.values.get('ctok_Corrected').status = 'used';
    assert.equal((await f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Corrected' })).status, 'succeeded');
    assert.equal(f.provider.tokenReads, 2); assert.equal(f.provider.native.paymentCalls.length, 1);
  });
});

test('competing same verified token seals one original command, attempt and POST across checkout instances', { timeout: 5000 }, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider network calls are allowed'));
  const f = fixture({}, {}, true), policy = scopedPolicy(f), tokens = tokenProofFixture(f, verifiedPair());
  tokens.add('ctok_Fixture'); serializedCheckoutFixture(f);
  const other = createShopperCheckout(f.deps), created = await f.checkout.create(f.row.id, f.input);
  const results = await Promise.all([f.checkout, other].map(checkout => checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' })));
  assert.ok(results.every(result => result.id === created.id)); assert.ok(results.some(result => result.status === 'succeeded'));
  assert.equal(tokens.reads.length, 2); assert.equal(f.state.sql.filter(q => q.sql.includes('SET engine_input_ciphertext')).length, 1);
  assert.equal(f.ledger.attempts.size, 1); assert.equal(policy.reservations.length, 1);
  assert.equal(f.provider.native.paymentCalls.length, 1); assert.equal(f.provider.native.chargeCount, 1);
  tokens.values.get('ctok_Fixture').status = 'used';
  assert.equal((await other.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' })).status, 'succeeded');
  assert.equal(tokens.reads.length, 2); assert.equal(f.provider.native.paymentCalls.length, 1);
});

test('competing different verified tokens keep only the winning original; losing token cannot replace it', { timeout: 5000 }, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider network calls are allowed'));
  const f = fixture({}, {}, true), policy = scopedPolicy(f), tokens = tokenProofFixture(f, verifiedPair());
  tokens.add('ctok_First'); tokens.add('ctok_Second'); serializedCheckoutFixture(f);
  const other = createShopperCheckout(f.deps), created = await f.checkout.create(f.row.id, f.input);
  const results = await Promise.allSettled([f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_First' }),
    other.pay(created.id, created.token, { confirmationToken: 'ctok_Second' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'shopper_checkout_changed');
  const sealed = structuredClone(f.state.checkouts.get(created.id)), winner = openedCommand(f, sealed).credential;
  const loser = winner === 'ctok_First' ? 'ctok_Second' : 'ctok_First';
  assert.equal(tokens.reads.length, 2); assert.equal(f.state.sql.filter(q => q.sql.includes('SET engine_input_ciphertext')).length, 1);
  assert.equal(f.ledger.attempts.size, 1); assert.equal(policy.reservations.length, 1);
  assert.equal(f.provider.native.paymentCalls.length, 1); assert.equal(f.provider.native.chargeCount, 1);
  assert.equal(f.provider.native.paymentCalls[0].body.confirmation_token, winner);
  await assert.rejects(() => other.pay(created.id, created.token, { confirmationToken: loser }), { code: 'shopper_checkout_changed' });
  tokens.values.get(winner).status = 'used';
  assert.equal((await other.pay(created.id, created.token, { confirmationToken: winner })).status, 'succeeded');
  const { action_ciphertext: ignoredBefore, ...immutableBefore } = sealed;
  const { action_ciphertext: ignoredAfter, ...immutableAfter } = f.state.checkouts.get(created.id);
  assert.deepEqual(immutableAfter, immutableBefore); assert.equal(tokens.reads.length, 2);
  assert.equal(f.provider.native.paymentCalls.length, 1);
});

test('previously sealed refused-token originals are never repaired or replaced by a corrected token', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider network calls are allowed'));
  const f = fixture(), tokens = tokenProofFixture(f), created = await f.checkout.create(f.row.id, f.input);
  tokens.add('ctok_Refused', { status: 'used' }); tokens.add('ctok_Corrected');
  const original = structuredClone(commandFixture(f, created, 'ctok_Refused'));
  await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Corrected' }), { code: 'shopper_checkout_changed' });
  assert.equal(tokens.reads.length, 0);
  await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Refused' }), { code: 'shopper_token_invalid' });
  assert.deepEqual(f.state.checkouts.get(created.id), original);
  assert.equal(f.ledger.attempts.size, 0); assert.equal(f.provider.native.paymentCalls.length, 0);
});

test('token expiry or authority change while waiting for the sealing lock leaves a fresh command unsealed', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider network calls are allowed'));
  for (const kind of ['token expiry', 'binding change', 'grant revocation']) await t.test(kind, async t => {
    const f = fixture({}, {}, true), policy = scopedPolicy(f), tokens = tokenProofFixture(f);
    const created = await f.checkout.create(f.row.id, f.input), original = structuredClone(f.state.checkouts.get(created.id));
    const proof = tokens.add('ctok_Fixture');
    serializedCheckoutFixture(f, () => {
      if (kind === 'token expiry') t.mock.method(Date, 'now', () => Date.parse(proof.expires_at));
      else if (kind === 'binding change') f.binding.accountId = 'biz_Changed';
      else policy.revoked = true;
    });
    await assert.rejects(() => f.checkout.pay(created.id, created.token, { confirmationToken: 'ctok_Fixture' }),
      { code: kind === 'token expiry' ? 'shopper_token_invalid' : kind === 'binding change' ? 'shopper_checkout_changed' : 'merchant_payment_not_authorized' });
    assert.deepEqual(f.state.checkouts.get(created.id), original); assert.equal(f.ledger.attempts.size, 0);
    assert.equal(policy.reservations.length, 0); assert.equal(f.provider.native.paymentCalls.length, 0);
  });
});

test('isolated PostgreSQL: checkout identity/commands immutable, review revocation allowed', { skip: !isolatedPostgres }, async t => {
  const { pool, cleanup } = await isolatedCheckoutDatabase();
  t.mock.method(globalThis, 'fetch', () => assert.fail('No native network calls are allowed'));
  try {
    await pool.query(`CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY);
      CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_resources(id uuid PRIMARY KEY);
      CREATE TABLE mulch_fee_stores(id uuid PRIMARY KEY);
      CREATE TABLE mulch_fee_attempts(id uuid PRIMARY KEY);`);
    assert.equal(await schemaReady(pool), false);
    const migration = readFileSync(new URL('../migrations/006_shopper_checkout.sql', import.meta.url), 'utf8');
    await pool.query(migration); await pool.query(migration); assert.equal(await schemaReady(pool), true);
    const owner = randomUUID(), store = randomUUID(), shipping = randomUUID(), reviewId = randomUUID(), id = randomUUID();
    await pool.query('INSERT INTO mulch_users VALUES($1);', [owner]); await pool.query('INSERT INTO mulch_app_stores VALUES($1);', [store]);
    await pool.query('INSERT INTO mulch_app_resources VALUES($1);', [shipping]);
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,
      tax_code_id,tax_mode,allowed_variants,shipping_resource_id,shipping_version,expires_at,approved_by,enabled)
      VALUES($1,$2,$3,'fixture.myshopify.com','gid://shopify/Shop/1','biz_Fixture','prod_Fixture','ptc_Fixture','exclusive',
      ARRAY['gid://shopify/ProductVariant/1'],$4,1,clock_timestamp()+interval '1 hour',$3,true)`, [reviewId, store, owner, shipping]);
    await pool.query(`INSERT INTO mulch_shopper_checkouts(id,store_id,owner_id,request_id,request_hash,capability_hash,capability_expires_at,
      provider,environment,parent_account_id,account_id,product_id,api_date,payload_version,shop_id,review_id,review_hash,binding_hash,cart_hash,config_hash,
      price_minor,gross_minor,tax_minor,tax_mode,summary,snapshot_ciphertext,expires_at)
      VALUES($1,$2,$3,$4,$5,$5,clock_timestamp()+interval '6 days','whop','production',$6,'biz_Fixture','prod_Fixture','2026-11-23-3',1,
      'gid://shopify/Shop/1',$7,$5,$5,$5,$5,10000,10800,800,'exclusive','{}','synthetic-ciphertext',clock_timestamp()+interval '14 minutes')`,
    [id, store, owner, randomUUID(), '1'.repeat(64), parent, reviewId]);
    for (const clause of ["account_id='biz_Foreign'", "provider='other'", 'gross_minor=10900', "snapshot_ciphertext='replacement'", "expires_at=expires_at+interval '1 minute'"])
      await assert.rejects(() => pool.query(`UPDATE mulch_shopper_checkouts SET ${clause} WHERE id=$1`, [id]), e => e.code === '23514');
    await pool.query('UPDATE mulch_shopper_checkouts SET engine_input_ciphertext=$2,command_hash=$3 WHERE id=$1', [id, 'synthetic-command', '2'.repeat(64)]);
    await assert.rejects(() => pool.query("UPDATE mulch_shopper_checkouts SET engine_input_ciphertext='replacement' WHERE id=$1", [id]), e => e.code === '23514');
    await pool.query("UPDATE mulch_shopper_checkouts SET action_ciphertext='synthetic-encrypted-action' WHERE id=$1", [id]);
    await pool.query('UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE id=$1', [reviewId]);
    await assert.rejects(() => pool.query("UPDATE mulch_shopper_checkout_reviews SET tax_mode='inclusive' WHERE id=$1", [reviewId]), e => e.code === '23514');
    await assert.rejects(() => pool.query('DELETE FROM mulch_shopper_checkouts WHERE id=$1', [id]), e => e.code === '23514');
  } finally {
    await cleanup();
  }
});

function discountedOfferFixture() {
  const f=fixture();f.row.plan='premium';
  const offer={id:randomUUID(),store_id:f.row.id,kind:'subscription-rule',version:1,status:'active',config:{productId:f.node.product.id,discountPercent:10}};
  const query=f.pool.query.bind(f.pool);
  f.pool.query=async (sql,values)=>sql.includes("kind IN ('subscription-rule','offer')")?{rows:[structuredClone(offer)]}:query(sql,values);
  const selector={offerId:offer.id,offerVersion:offer.version};
  return {...f,offer,selector};
}

test('published discount uses new tax quote, exact fee engine and the original idempotent payment path',async()=>{
  const f=discountedOfferFixture(), created=await f.checkout.createWithOffer(f.row.id,f.input,f.selector);
  assert.equal(created.summary.originalGoodsMinor,'10000');assert.equal(created.summary.discountMinor,'1000');
  assert.equal(created.summary.goodsMinor,'9000');assert.equal(created.summary.shippingMinor,'500');
  assert.equal(created.summary.priceMinor,'9500');
  assert.equal(BigInt(created.summary.grossMinor),BigInt(created.summary.priceMinor)*108n/100n);
  assert.equal(created.summary.addedBuyerFeeMinor,'0');
  assert.equal((await f.checkout.createWithOffer(f.row.id,f.input,f.selector)).id,created.id);
  const result=await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'});
  assert.equal(result.status,'succeeded');
  const attempt=[...f.ledger.attempts.values()][0];
  assert.equal(attempt.gross_minor,created.summary.grossMinor);
  assert.equal(attempt.fee_minor,((BigInt(attempt.gross_minor)*150n+5000n)/10000n).toString());
  assert.equal(attempt.actual_fee_minor,attempt.fee_minor);assert.equal(f.provider.native.chargeCount,1);
  await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'});
  assert.equal(f.provider.native.chargeCount,1);
  await assert.rejects(()=>f.checkout.create(f.row.id,f.input),error=>error.code==='shopper_request_conflict');
});

test('changed or unpublished discounted offer cannot submit a new payment; public input cannot choose prices',async()=>{
  const f=discountedOfferFixture(), created=await f.checkout.createWithOffer(f.row.id,f.input,f.selector);
  f.offer.config.discountPercent=20;
  await assert.rejects(()=>f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'}));
  assert.equal(f.provider.native.chargeCount,0);
  const unpublished=discountedOfferFixture();unpublished.offer.status='draft';
  await assert.rejects(()=>unpublished.checkout.createWithOffer(unpublished.row.id,unpublished.input,unpublished.selector));
  for(const field of ['priceMinor','offerId','discountPercent']) {
    const f=fixture();await assert.rejects(()=>f.checkout.create(f.row.id,{...f.input,[field]:'1'}));
    assert.equal(f.provider.native.chargeCount,0);
  }
  const disabled=fixture({WHOP_ENVIRONMENT:'disabled'});
  await assert.rejects(()=>disabled.checkout.createWithOffer(disabled.row.id,disabled.input,{offerId:randomUUID(),offerVersion:1}));
  assert.equal(disabled.provider.native.chargeCount,0);
});

function savedBuyer(f) {
  const proof = { subject: 'user_SavedBuyer', accountId: f.binding.accountId, memberId: 'mber_SavedBuyer', paymentMethodId: 'payt_SavedBuyer' };
  const submit = f.provider.createPayment.bind(f.provider);
  f.provider.createPayment = async (body, key) => {
    assert.equal(body.member_id, proof.memberId); assert.equal(body.payment_method_id, proof.paymentMethodId);
    assert.equal(body.off_session, false); assert.equal('confirmation_token' in body, false);
    const result = await submit(body, key);
    Object.assign(result, { member_id: proof.memberId, payment_method_id: proof.paymentMethodId, user: { id: proof.subject } });
    return result;
  };
  return { credential: { memberId: proof.memberId, paymentMethodId: proof.paymentMethodId, offSession: false }, verifyBuyer: async () => ({ ...proof }) };
}
test('private saved-card upsell uses the actual shared fee engine and reconciles after buyer session expiry without replay', async () => {
  const f = fixture(), auth = savedBuyer(f), created = await f.checkout.create(f.row.id, f.input);
  const result = await f.checkout.payWithSavedMethod(created.id, created.token, auth);
  assert.equal(result.status, 'succeeded'); assert.equal(f.provider.tokenReads, 0); assert.equal(f.provider.native.chargeCount, 1);
  const attempt = [...f.ledger.attempts.values()][0]; assert.equal(attempt.fee_minor, '170'); assert.equal(attempt.actual_fee_minor, '170');
  auth.verifyBuyer = async () => { throw Error('Original buyer session expired'); }; f.state.noAuthority = true;
  assert.equal((await f.checkout.get(created.id, created.token)).status, 'succeeded');
  assert.equal(f.provider.native.chargeCount, 1);
  assert.equal(JSON.stringify(result).includes('payt_SavedBuyer'), false);
});
test('public pay rejects saved IDs and private saved-card proof cannot change account, method or identity', async () => {
  const f = fixture(), auth = savedBuyer(f), created = await f.checkout.create(f.row.id, f.input);
  await assert.rejects(f.checkout.pay(created.id, created.token, { memberId: auth.credential.memberId, paymentMethodId: auth.credential.paymentMethodId }));
  const proof = await auth.verifyBuyer(); auth.verifyBuyer = async () => ({ ...proof, accountId: 'biz_OtherStore' });
  await assert.rejects(f.checkout.payWithSavedMethod(created.id, created.token, auth));
  assert.equal(f.provider.native.chargeCount, 0);
});


test('private lifecycle quote validates real tax and shipping without checkout, fee, card or order work', async () => {
  const f = fixture(), quoted = await f.checkout.quoteForSubscription(f.row.id, f.input);
  assert.equal(quoted.priceMinor, '10500'); assert.equal(quoted.grossMinor, '11340'); assert.equal(quoted.taxMinor, '840');
  assert.equal(quoted.shippingMinor, '500'); assert.equal(quoted.nativeQuoteVerified, true);
  assert.equal(quoted.shopifyOrderVerified, false); assert.equal(quoted.chargePerformed, false);
  assert.match(quoted.quoteHash, /^[a-f0-9]{64}$/);
  assert.equal(f.state.checkouts.size, 0); assert.equal(f.ledger.attempts.size, 0);
  assert.equal(f.provider.native.chargeCount, 0); assert.equal(f.provider.tokenReads, 0);
  assert.equal(f.state.sql.some(q => q.sql.startsWith('INSERT INTO mulch_shopper_checkouts')), false);
  assert.doesNotMatch(JSON.stringify(quoted), /Buyer Private|99 Private|buyer_private/i);
  const changed = structuredClone(f.input); changed.shippingAddress.line1 = 'Different isolated address';
  const other = await f.checkout.quoteForSubscription(f.row.id, changed);
  assert.notEqual(other.quoteHash, quoted.quoteHash, 'Consent pricing binds the exact address, not only an amount');
});

test('private lifecycle quote applies owned merchandise discounts and rejects revoked quote authority', async () => {
  const f = discountedOfferFixture(), quoted = await f.checkout.quoteForSubscription(f.row.id, f.input, f.selector);
  assert.equal(quoted.goodsMinor, '9000'); assert.equal(quoted.discountMinor, '1000');
  assert.equal(quoted.shippingMinor, '500'); assert.equal(quoted.grossMinor, '10260');
  assert.equal(f.state.checkouts.size, 0); assert.equal(f.provider.native.chargeCount, 0);
  const stale = discountedOfferFixture(); stale.provider.afterQuote = () => { stale.offer.status = 'draft'; };
  await assert.rejects(() => stale.checkout.quoteForSubscription(stale.row.id, stale.input, stale.selector));
  assert.equal(stale.state.checkouts.size, 0); assert.equal(stale.ledger.attempts.size, 0);
  const blocked = fixture({ WHOP_ENVIRONMENT: 'disabled' });
  await assert.rejects(() => blocked.checkout.quoteForSubscription(blocked.row.id, blocked.input), e => e.code === 'shopper_checkout_unavailable');
  assert.equal(blocked.provider.native.quoteCalls.length, 0);
});

function changeTestAddressVersion(f, created, version) {
  const row=f.state.checkouts.get(created.id),vault=new Vault(f.env.PAYLOAD_ENCRYPTION_KEY);
  const snapshot=vault.open(row.snapshot_ciphertext,`mulch-shopper-snapshot:${row.id}`);
  if(version===undefined)delete snapshot.config.orderAddressVersion;else snapshot.config.orderAddressVersion=version;
  row.config_hash=snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY,'config',snapshot.config);
  row.snapshot_ciphertext=vault.seal(snapshot,`mulch-shopper-snapshot:${row.id}`);
  return {row,snapshot}; // Test fixture only: production immutability forbids this update.
}
function testOrderPayload(row,key) {
  return buildShopperOrderPayload(row,{id:randomUUID(),payment_id:'pay_Fixture',quote_id:'pq_Fixture',counted_at:new Date().toISOString()},openOrderSnapshot(row,key));
}

test('all fresh one-time, subscription, delivery, upsell and retention catalogs seal address v2 and retain it during current rechecks',async()=>{
  for(const kind of ['one-time','subscription','delivery','upsell','retention']) {
    const f=kind==='upsell'?discountedOfferFixture():fixture();
    let created;
    if(kind==='subscription')created=await f.checkout.createForSubscription(f.row.id,f.input);
    else if(kind==='delivery')created=await f.checkout.createForSubscription(f.row.id,f.input,{delivery:{subscriptionId:randomUUID(),cycleNumber:2,
      deliveryId:randomUUID(),deliveryVersion:1,requestedDeliveryAt:new Date(Date.now()+86400000).toISOString()}});
    else if(kind==='upsell')created=await f.checkout.createWithOffer(f.row.id,f.input,f.selector);
    else if(kind==='retention') {
      const selector={offerId:randomUUID(),offerVersion:1,retentionAgreementId:randomUUID()};
      const pricing={...selector,kind:'cancel-flow',basisPoints:0,productId:f.node.product.id,retentionQuoteId:randomUUID(),
        subscriptionId:randomUUID(),retentionTermsHash:'f'.repeat(64),cycleNumber:2};
      f.checkout=createShopperCheckout({...f.deps,retentionPricing:async()=>({...pricing})});
      created=await f.checkout.createWithOffer(f.row.id,f.input,selector);
    } else created=await f.checkout.create(f.row.id,f.input);
    const row=f.state.checkouts.get(created.id),snapshot=openOrderSnapshot(row,f.env.PAYLOAD_ENCRYPTION_KEY);
    assert.equal(snapshot.config.orderAddressVersion,2);assert.equal(row.payload_version,1);
    assert.equal(row.config_hash,snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY,'config',snapshot.config));
    const payload=testOrderPayload(row,f.env.PAYLOAD_ENCRYPTION_KEY);
    for(const field of ['billingAddress','shippingAddress']) {
      assert.equal(payload.order[field].firstName,'Buyer Private');assert.equal(payload.order[field].lastName,'Name');
      assert.equal(`${payload.order[field].firstName} ${payload.order[field].lastName}`,f.input.billing.name);
    }
    assert.equal((await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'})).status,'succeeded');
    assert.equal(openOrderSnapshot(f.state.checkouts.get(created.id),f.env.PAYLOAD_ENCRYPTION_KEY).config.orderAddressVersion,2);
  }
});

test('new mononym cart has two real nonempty last names without invented first name or surname',async()=>{
  const f=fixture();f.input.billing.name='Björk';const created=await f.checkout.create(f.row.id,f.input);
  const payload=testOrderPayload(f.state.checkouts.get(created.id),f.env.PAYLOAD_ENCRYPTION_KEY);
  for(const field of ['billingAddress','shippingAddress'])assert.deepEqual([payload.order[field].firstName,payload.order[field].lastName],['','Björk']);
});

test('legacy unsubmitted carts and prepared attempts fail before authority, token, quote, payment or grant reservation; same request returns the unchanged cart',async()=>{
  for(const version of [undefined,1])for(const prepared of [false,true]) {
    const f=fixture(),policy=scopedPolicy(f),created=await f.checkout.create(f.row.id,f.input);
    const {row,snapshot}=changeTestAddressVersion(f,created,version);
    if(prepared) {
      const intent={credential:'ctok_Fixture',orderReference:`mulch-checkout:${row.id}`,priceMinor:snapshot.cart.priceMinor,
        expectedGrossMinor:snapshot.cart.grossMinor,expectedTaxMinor:snapshot.cart.taxMinor,taxTreatment:snapshot.cart.overrideTaxType,
        billingAddress:snapshot.cart.billingAddress,shippingAddress:snapshot.cart.shippingAddress};
      row.command_hash=snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY,'engine-command',intent);
      row.engine_input_ciphertext=new Vault(f.env.PAYLOAD_ENCRYPTION_KEY).seal(intent,`mulch-shopper-command:${row.id}`);
      const a={id:randomUUID(),store_id:row.store_id,command_key:`mulch-checkout-${row.id}`,order_reference:intent.orderReference,
        request_hash:row.command_hash,status:'prepared',first_submit_at:null};
      f.ledger.attempts.set(a.id,a);f.ledger.store.pending_attempt_id=a.id;
    }
    const before={row:structuredClone(row),attempts:structuredClone([...f.ledger.attempts.values()]),store:structuredClone(f.ledger.store),
      quotes:f.provider.native.quoteCalls.length,reads:f.state.nativeReads,owners:f.state.authority,assertions:policy.assertions.length};
    assert.deepEqual(await f.checkout.create(f.row.id,f.input),created);
    await assert.rejects(()=>f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'}),e=>e.code==='shopper_fresh_cart_required'&&e.status===409&&/fresh cart/i.test(e.message));
    await assert.rejects(()=>f.checkout.payWithSavedMethod(created.id,created.token,savedBuyer(f)),e=>e.code==='shopper_fresh_cart_required');
    assert.equal(f.provider.native.quoteCalls.length,before.quotes);assert.equal(f.provider.native.chargeCount,0);assert.equal(f.provider.tokenReads,0);
    assert.equal(f.state.nativeReads,before.reads);assert.equal(f.state.authority,before.owners);assert.equal(policy.assertions.length,before.assertions);
    assert.equal(policy.reservations.length,0);assert.deepEqual(row,before.row);assert.deepEqual([...f.ledger.attempts.values()],before.attempts);
    assert.deepEqual(f.ledger.store,before.store);assert.equal((await f.checkout.get(created.id,created.token)).status,prepared?'prepared':'ready');
    f.input.requestId=randomUUID();const fresh=await f.checkout.create(f.row.id,f.input);
    assert.notEqual(fresh.id,created.id);assert.equal(openOrderSnapshot(f.state.checkouts.get(fresh.id),f.env.PAYLOAD_ENCRYPTION_KEY).config.orderAddressVersion,2);
  }
});

test('unsupported sealed address versions cannot read or pay and cannot reach provider or policy',async()=>{
  for(const version of [0,3,'2',null,false]) {
    const f=fixture(),policy=scopedPolicy(f),created=await f.checkout.create(f.row.id,f.input);changeTestAddressVersion(f,created,version);
    const before={quotes:f.provider.native.quoteCalls.length,assertions:policy.assertions.length,owners:f.state.authority};
    await assert.rejects(()=>f.checkout.get(created.id,created.token),e=>e.code==='shopper_checkout_changed');
    await assert.rejects(()=>f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'}),e=>e.code==='shopper_checkout_changed');
    assert.equal(f.provider.native.quoteCalls.length,before.quotes);assert.equal(policy.assertions.length,before.assertions);
    assert.equal(f.state.authority,before.owners);assert.equal(policy.reservations.length,0);assert.equal(f.ledger.attempts.size,0);
  }
});

test('historically captured v1 keeps original reads, reconciliation and completion with no quote, replay or new grant',async()=>{
  const completed=[],f=fixture({}, {orderWriteback:{async complete(id){completed.push(id);return {state:'recorded'};}}}),policy=scopedPolicy(f);
  const created=await f.checkout.create(f.row.id,f.input);await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'});
  const {row}=changeTestAddressVersion(f,created,undefined),a=[...f.ledger.attempts.values()][0];
  const before={quotes:f.provider.native.quoteCalls.length,posts:f.provider.native.paymentCalls.length,tokens:f.provider.tokenReads,
    assertions:policy.assertions.length,attempt:a.id,marker:a.first_submit_at,command:row.command_hash,cipher:row.snapshot_ciphertext};
  policy.revoked=true;f.state.noAuthority=true;f.reviewed.enabled=false;f.node.price='999.00';
  assert.equal((await f.checkout.get(created.id,created.token)).status,'succeeded');
  assert.equal((await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'})).status,'succeeded');
  assert.deepEqual(await f.checkout.reconcileCompletion({checkoutId:created.id,attemptId:a.id,storeId:f.row.id,accountId:f.binding.accountId,
    paymentId:a.payment_id,source:'internal',type:'mulch.checkout.reconcile'}),{paymentStatus:'succeeded',orderState:'recorded',retry:false});
  assert.deepEqual(completed,[created.id]);assert.equal(f.provider.native.quoteCalls.length,before.quotes);assert.equal(f.provider.native.paymentCalls.length,before.posts);
  assert.equal(f.provider.tokenReads,before.tokens);assert.equal(policy.assertions.length,before.assertions);assert.equal(policy.reservations.length,1);
  assert.equal(a.id,before.attempt);assert.equal(a.first_submit_at,before.marker);assert.equal(row.command_hash,before.command);assert.equal(row.snapshot_ciphertext,before.cipher);
  const p=testOrderPayload(row,f.env.PAYLOAD_ENCRYPTION_KEY);assert.equal(p.order.billingAddress.firstName,'Buyer Private Name');assert.equal(p.order.shippingAddress.lastName,'');
});

test('legacy uncertain submitted original retains unknown status and markers without replay or fresh-cart instruction',async()=>{
  const f=fixture(),policy=scopedPolicy(f),created=await f.checkout.create(f.row.id,f.input);f.provider.native.failOnce=true;
  await assert.rejects(()=>f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'}),e=>e.code==='provider_outcome_unknown');
  changeTestAddressVersion(f,created,undefined);const a=[...f.ledger.attempts.values()][0],before=structuredClone(a),posts=f.provider.native.paymentCalls.length;
  const assertions=policy.assertions.length,reservations=policy.reservations.length;
  assert.equal((await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'})).status,'unknown');
  assert.equal(f.provider.native.paymentCalls.length,posts);assert.equal(policy.assertions.length,assertions);assert.equal(policy.reservations.length,reservations);
  assert.deepEqual(a,before);assert.equal(f.ledger.store.pending_attempt_id,a.id);
});

test('isolated PostgreSQL: real fresh v2 checkout and legacy unsubmitted/captured contracts, no native network', {timeout:45000,skip:!isolatedPostgres},async t=>{
  const {pool,cleanup}=await isolatedCheckoutDatabase();
  try {
    t.mock.method(globalThis,'fetch',()=>assert.fail('No native network calls are allowed'));
    await pool.query(readFileSync(new URL('../../fee-service/migrations/001_fee_ledger.sql',import.meta.url),'utf8'));
    await pool.query(`CREATE TABLE IF NOT EXISTS mulch_schema_migrations(version integer PRIMARY KEY);
      CREATE TABLE mulch_users(id uuid PRIMARY KEY);CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_resources(id uuid PRIMARY KEY,store_id uuid,kind text,version integer,status text,config jsonb);
      CREATE TABLE mulch_customer_subscriptions(id uuid,initial_checkout_id uuid,store_id uuid);
      CREATE TABLE mulch_app_consents(id uuid PRIMARY KEY,store_id uuid,user_id uuid,policy_version text);`);
    await pool.query(readFileSync(new URL('../migrations/006_shopper_checkout.sql',import.meta.url),'utf8'));
    async function insert(table,row,jsonKeys=[]) {
      const keys=Object.keys(row);
      await pool.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_,i)=>`$${i+1}`).join(',')})`,
        keys.map(k=>jsonKeys.includes(k)?JSON.stringify(row[k]):row[k]));
    }
    async function seedBase(f) {
      await insert('mulch_users',{id:f.row.owner_id});await insert('mulch_users',{id:f.reviewed.approved_by});
      await insert('mulch_app_stores',{id:f.row.id});await insert('mulch_app_resources',f.shipping,['config']);
      await insert('mulch_shopper_checkout_reviews',f.reviewed);
      await insert('mulch_app_consents',{id:f.state.consentId,store_id:f.row.id,user_id:f.row.owner_id,policy_version:POLICY_VERSION});
    }
    function actualCheckout(f) {
      f.ledger=new Repository(pool);f.models.fees.repository=f.ledger;
      const policy=scopedPolicy(f,['one_time']);
      f.checkout=createShopperCheckout({...f.deps,pool});return policy;
    }
    function uniqueD2Payment(f) {
      const submit=f.provider.createPayment.bind(f.provider);
      f.provider.createPayment=async(body,key)=>{
        const payment=await submit(body,key);
        if(!payment.id.startsWith('pay_D2')) {
          const original=payment.id;
          payment.id=`pay_D2${f.row.id.replaceAll('-','')}${original.replaceAll('_','')}`;
          f.provider.native.payments.delete(original);f.provider.native.payments.set(payment.id,payment);
        }
        return payment;
      };
    }
    await t.test('new actual checkout seals v2, keeps API version 1 and full-name address mapping through payment',async()=>{
      const f=fixture({}, {}, true);await seedBase(f);const policy=actualCheckout(f);
      const created=await f.checkout.create(f.row.id,f.input);
      const row=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0];
      const snapshot=openOrderSnapshot(row,f.env.PAYLOAD_ENCRYPTION_KEY),p=testOrderPayload(row,f.env.PAYLOAD_ENCRYPTION_KEY);
      assert.equal(snapshot.config.orderAddressVersion,2);assert.equal(row.payload_version,1);
      assert.equal(row.config_hash,snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY,'config',snapshot.config));
      for(const field of ['billingAddress','shippingAddress'])assert.deepEqual([p.order[field].firstName,p.order[field].lastName],['Buyer Private','Name']);
      assert.deepEqual(await f.checkout.create(f.row.id,f.input),created);
      assert.equal((await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'})).status,'succeeded');
      assert.equal(policy.reservations.length,1);assert.equal(f.provider.native.chargeCount,1);
      assert.equal((await pool.query('SELECT count(*) FROM mulch_fee_attempts WHERE store_id=$1',[f.row.id])).rows[0].count,'1');
      await assert.rejects(()=>pool.query("UPDATE mulch_shopper_checkouts SET config_hash=$2 WHERE id=$1",[row.id,'f'.repeat(64)]),{code:'23514'});
    });
    await t.test('D2: refused, expired, foreign and billing-mismatched tokens leave no seal or attempt; corrected token pays once',async()=>{
      const f=fixture({}, {}, true);await seedBase(f);const policy=actualCheckout(f);uniqueD2Payment(f);
      const tokens=tokenProofFixture(f),created=await f.checkout.create(f.row.id,f.input);
      const original=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0];
      tokens.add('ctok_Refused',{status:'used'});
      tokens.add('ctok_Expired',{expires_at:new Date(Date.now()-1000).toISOString()});
      tokens.add('ctok_Billing').billing_address.line1='Synthetic other street';tokens.add('ctok_Corrected');
      const quotes=f.provider.native.quoteCalls.length;
      for(const [confirmationToken,code] of [['ctok_Refused','shopper_token_invalid'],['ctok_Expired','shopper_token_invalid'],
        ['ctok_Foreign','shopper_provider_unavailable'],['ctok_Billing','shopper_token_location_mismatch']]) {
        await assert.rejects(()=>f.checkout.pay(created.id,created.token,{confirmationToken}),{code});
        assert.deepEqual((await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0],original);
        assert.equal((await pool.query('SELECT count(*) FROM mulch_fee_attempts WHERE store_id=$1',[f.row.id])).rows[0].count,'0');
        assert.equal(policy.reservations.length,0);assert.equal(f.provider.native.paymentCalls.length,0);
        assert.equal(f.provider.native.quoteCalls.length,quotes);
      }
      assert.deepEqual(await f.checkout.create(f.row.id,f.input),created);
      assert.equal((await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Corrected'})).status,'succeeded');
      const sealed=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0];
      assert.equal(openedCommand(f,sealed).credential,'ctok_Corrected');assert.equal(sealed.snapshot_ciphertext,original.snapshot_ciphertext);
      assert.equal((await pool.query('SELECT count(*) FROM mulch_fee_attempts WHERE store_id=$1',[f.row.id])).rows[0].count,'1');
      assert.equal(policy.reservations.length,1);assert.equal(f.provider.native.paymentCalls.length,1);assert.equal(f.provider.native.chargeCount,1);
      tokens.values.get('ctok_Corrected').status='used';
      assert.equal((await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Corrected'})).status,'succeeded');
      assert.equal(tokens.reads.length,5);assert.equal(f.provider.native.paymentCalls.length,1);
      await assert.rejects(()=>pool.query('UPDATE mulch_shopper_checkouts SET engine_input_ciphertext=$2 WHERE id=$1',
        [created.id,'SYNTHETIC_REPLACEMENT_FORBIDDEN']),{code:'23514'});
    });
    for(const different of [false,true])await t.test(`D2: competing ${different?'different':'same'} verified tokens use one durable command, attempt and POST`,async()=>{
      const f=fixture({}, {}, true);await seedBase(f);const policy=actualCheckout(f);uniqueD2Payment(f);
      const tokens=tokenProofFixture(f,verifiedPair());tokens.add('ctok_First');if(different)tokens.add('ctok_Second');
      const other=createShopperCheckout({...f.deps,pool}),created=await f.checkout.create(f.row.id,f.input);
      const original=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0];
      const results=await Promise.allSettled([f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_First'}),
        other.pay(created.id,created.token,{confirmationToken:different?'ctok_Second':'ctok_First'})]);
      assert.equal(results.filter(result=>result.status==='fulfilled').length,different?1:2);
      if(different)assert.equal(results.find(result=>result.status==='rejected').reason.code,'shopper_checkout_changed');
      const sealed=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0],intent=openedCommand(f,sealed);
      assert.equal(sealed.snapshot_ciphertext,original.snapshot_ciphertext);
      assert.equal(sealed.command_hash,snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY,'engine-command',intent));
      const attempts=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1',[f.row.id])).rows;
      assert.equal(attempts.length,1);assert.equal(attempts[0].request_hash,sealed.command_hash);assert.ok(attempts[0].first_submit_at);
      assert.equal(policy.reservations.length,1);assert.equal(f.provider.native.paymentCalls.length,1);assert.equal(f.provider.native.chargeCount,1);
      assert.equal(f.provider.native.paymentCalls[0].body.confirmation_token,intent.credential);
      tokens.values.get(intent.credential).status='used';
      assert.equal((await other.pay(created.id,created.token,{confirmationToken:intent.credential})).status,'succeeded');
      if(different)await assert.rejects(()=>other.pay(created.id,created.token,{confirmationToken:intent.credential==='ctok_First'?'ctok_Second':'ctok_First'}),
        {code:'shopper_checkout_changed'});
      const latest=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0];
      assert.equal(latest.command_hash,sealed.command_hash);assert.equal(latest.engine_input_ciphertext,sealed.engine_input_ciphertext);
      assert.equal(latest.snapshot_ciphertext,sealed.snapshot_ciphertext);assert.equal(tokens.reads.length,2);
      assert.equal(f.provider.native.paymentCalls.length,1);assert.equal(policy.reservations.length,1);
    });
    await t.test('persisted legacy unsubmitted and prepared originals fail before provider, FeeEngine or grant and remain byte-for-byte immutable',async()=>{
      for(const prepared of [false,true]) {
        const f=fixture({}, {}, true),created=await f.checkout.create(f.row.id,f.input),{row,snapshot}=changeTestAddressVersion(f,created,undefined);
        await seedBase(f);
        if(prepared) {
          const intent={credential:'ctok_Fixture',orderReference:`mulch-checkout:${row.id}`,priceMinor:snapshot.cart.priceMinor,
            expectedGrossMinor:snapshot.cart.grossMinor,expectedTaxMinor:snapshot.cart.taxMinor,taxTreatment:snapshot.cart.overrideTaxType,
            billingAddress:snapshot.cart.billingAddress,shippingAddress:snapshot.cart.shippingAddress};
          row.command_hash=snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY,'engine-command',intent);
          row.engine_input_ciphertext=new Vault(f.env.PAYLOAD_ENCRYPTION_KEY).seal(intent,`mulch-shopper-command:${row.id}`);
        }
        await insert('mulch_shopper_checkouts',row,['summary']);
        await insert('mulch_fee_stores',f.ledger.store);
        if(prepared)await insert('mulch_fee_attempts',{id:randomUUID(),store_id:row.store_id,command_key:`mulch-checkout-${row.id}`,
          order_reference:`mulch-checkout:${row.id}`,request_hash:row.command_hash,policy_version:POLICY_VERSION,status:'prepared',
          quote_id:'pq_Fixture',gross_minor:row.gross_minor,tax_minor:row.tax_minor,fee_minor:'170',basis_points:150,
          payload_ciphertext:'SYNTHETIC_ENCRYPTED_PAYLOAD',quote_expires_at:row.expires_at});
        const original=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[row.id])).rows[0];
        const attempts=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1',[row.store_id])).rows;
        const store=(await pool.query('SELECT * FROM mulch_fee_stores WHERE id=$1',[row.store_id])).rows[0];
        const quotes=f.provider.native.quoteCalls.length,policy=actualCheckout(f),owners=f.state.authority;
        await assert.rejects(()=>f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'}),e=>e.code==='shopper_fresh_cart_required');
        assert.deepEqual(await f.checkout.create(f.row.id,f.input),created);
        assert.equal(f.provider.native.quoteCalls.length,quotes);assert.equal(f.provider.native.chargeCount,0);assert.equal(f.provider.tokenReads,0);
        assert.equal(f.state.authority,owners);assert.equal(policy.assertions.length,0);assert.equal(policy.reservations.length,0);
        assert.deepEqual((await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[row.id])).rows[0],original);
        assert.deepEqual((await pool.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1',[row.store_id])).rows,attempts);
        assert.deepEqual((await pool.query('SELECT * FROM mulch_fee_stores WHERE id=$1',[row.store_id])).rows[0],store);
        assert.equal((await f.checkout.get(created.id,created.token)).status,prepared?'prepared':'ready');
      }
    });
    await t.test('already captured persisted v1 reconciles original payment without a new quote or reservation',async()=>{
      const f=fixture({}, {}, true),created=await f.checkout.create(f.row.id,f.input);await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'});
      const {row}=changeTestAddressVersion(f,created,undefined),a=[...f.ledger.attempts.values()][0];
      // FakeProvider starts its IDs at pay_1 per instance; make this independent
      // historical fixture unique before inserting it in the shared test DB.
      const payment=f.provider.native.payments.get(a.payment_id);f.provider.native.payments.delete(a.payment_id);
      a.payment_id='pay_HistoricalFixture';payment.id=a.payment_id;f.provider.native.payments.set(a.payment_id,payment);
      await seedBase(f);await insert('mulch_fee_stores',f.ledger.store);await insert('mulch_shopper_checkouts',row,['summary']);
      await insert('mulch_fee_attempts',{...a,policy_version:POLICY_VERSION});
      const policy=actualCheckout(f);policy.revoked=true;f.state.noAuthority=true;
      const before={quotes:f.provider.native.quoteCalls.length,posts:f.provider.native.paymentCalls.length,command:row.command_hash,cipher:row.snapshot_ciphertext};
      assert.equal((await f.checkout.get(created.id,created.token)).status,'succeeded');
      assert.equal((await f.checkout.pay(created.id,created.token,{confirmationToken:'ctok_Fixture'})).status,'succeeded');
      assert.equal(policy.assertions.length,0);assert.equal(policy.reservations.length,0);
      assert.equal(f.provider.native.quoteCalls.length,before.quotes);assert.equal(f.provider.native.paymentCalls.length,before.posts);
      const saved=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[row.id])).rows[0];
      assert.equal(saved.command_hash,before.command);assert.equal(saved.snapshot_ciphertext,before.cipher);
      assert.equal(openOrderSnapshot(saved,f.env.PAYLOAD_ENCRYPTION_KEY).config.orderAddressVersion,undefined);
      const p=testOrderPayload(saved,f.env.PAYLOAD_ENCRYPTION_KEY);assert.equal(p.order.billingAddress.firstName,'Buyer Private Name');assert.equal(p.order.shippingAddress.lastName,'');
    });
  } finally {
    await cleanup();
  }
});

test('unrecognized province is rejected before native quote, card-token verification, checkout creation and payment', async()=>{
  const f=fixture();
  f.input.shippingAddress.state='Not a real province';
  await assert.rejects(()=>f.checkout.create(f.row.id,f.input),{code:'shopper_address_region_invalid'});
  assert.equal(f.state.checkouts.size,0);
  assert.equal(f.state.nativeReads,0);
  assert.equal(f.provider.tokenReads,0);
  assert.equal(f.provider.native.quotes.size,0);
  assert.equal(f.provider.native.payments.size,0);
  assert.equal(f.ledger.attempts.size,0);
});

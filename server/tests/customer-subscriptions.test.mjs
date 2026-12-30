import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createCustomerSubscriptions, customerSubscriptionTerms, matchesCustomerSubscriptionsPublic,
  customerSubscriptionsSchemaReady, createCustomerSubscriptionProvider, CustomerSubscriptionPaymentAdapter } from '../src/customer-subscriptions.js';
import { discountedGoodsMinor, offerDiscountBasisPoints } from '../src/shopper-offer-pricing.js';
import { customerRetentionTermsHash } from '../src/customer-retention.js';
import { createCustomerUpsellPaymentAdapter } from '../src/customer-upsells-provider.js';
import { CUSTOMER_SUBSCRIPTION_SCOPES } from '../src/customer-subscriptions-provider.js';
import { errorResponse } from '../src/security.js';
import { WhopProvider, API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { FeeEngine } from '../../fee-service/src/engine.js';
import { WhopPaymentAdapter } from '../../fee-service/src/whop-payment-adapter.js';
import { Vault } from '../../fee-service/src/vault.js';
import { POLICY_VERSION, FeeError } from '../../fee-service/src/policy.js';
import { FakeProvider, money } from '../../fee-service/tests/fixtures.mjs';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { openOrderSnapshot, snapshotMac, verifyCapturedCheckout, buildShopperOrderPayload } from '../src/shopper-order-contract.js';

// All data, credentials and provider replies in this file are isolated fixtures.
// No database, native provider, credential lookup, activation or migration runs.
const env = Object.freeze({ APP_ORIGIN: 'https://subscriptions.example.test', WHOP_ENVIRONMENT: 'production',
  WHOP_PLATFORM_ACCOUNT_ID: MERCHANT_WHOP_PARENT, WHOP_API_KEY: 'SYNTHETIC_TEST_PAYMENT_ONLY',
  MULCH_MERCHANT_WHOP_API_KEY: 'SYNTHETIC_TEST_ONBOARDING_ONLY', MULCH_BILLING_API_KEY: 'SYNTHETIC_TEST_BILLING_ONLY',
  PAYLOAD_ENCRYPTION_KEY: '31'.repeat(32), MULCH_CUSTOMER_SUBSCRIPTIONS_ENABLED: 'yes', MULCH_SHOPPER_CHECKOUT_ENABLED: 'yes',
  MULCH_TRANSACTION_FEES_ENABLED: 'yes', MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true', LIVE_PAYMENT_ACTIVATION_APPROVED: 'true',
  TAX_INCLUSIVE_SANDBOX_VERIFIED: 'true', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'true', BUYER_FEES_DISABLED_VERIFIED: 'true' });
const clone = v => structuredClone(v);
const vault = new Vault(env.PAYLOAD_ENCRYPTION_KEY);
class TestProvider extends WhopProvider {
  constructor() { super(env, () => assert.fail('Native HTTP must never run')); this.fixture = new FakeProvider(); this.reads = 0; }
  quote(...args) { return this.fixture.quote(...args); }
  async createPayment(...args) {
    try { return await this.fixture.createPayment(...args); }
    finally { for (const p of this.fixture.payments.values()) {
      const submitted = this.fixture.paymentCalls.find(c => c.body.quote_id === p.quote_id);
      Object.assign(p, { member_id: 'mber_SyntheticBuyer', user: { id: 'user_SyntheticBuyer' },
        payment_method_id: submitted.body.payment_method_id ?? 'payt_SyntheticCard' });
    } }
  }
  async payment(id) { this.reads++; return this.fixture.payment(id); }
  applicationFee(...args) { return this.fixture.applicationFee(...args); }
  async readProduct(id, accountId) { return { id, accountId, taxCodeId: 'ptc_Test', collectShippingAddress: true }; }
}
class Ledger {
  constructor(store) { this.store = store; this.attempts = new Map(); this.captures = 0; }
  async getStore() { return clone(this.store); }
  async getAttempt(id) { return clone(this.attempts.get(id)); }
  async start(storeId, key, requestHash, orderReference) {
    const old = [...this.attempts.values()].find(a => a.command_key === key);
    if (old) { if (old.request_hash !== requestHash) throw new FeeError('idempotency_conflict', 'Test conflict', 409); return { store: clone(this.store), attempt: clone(old), created: false }; }
    if (this.store.pending_attempt_id) throw new FeeError('store_busy', 'Synthetic unresolved payment', 409);
    const a = { id: randomUUID(), store_id: storeId, command_key: key, request_hash: requestHash, order_reference: orderReference,
      status: 'quoting', refunded_minor: '0', policy_version: POLICY_VERSION };
    this.attempts.set(a.id, a); this.store.pending_attempt_id = a.id; return { store: clone(this.store), attempt: clone(a), created: true };
  }
  async prepare(id, quote, tax, fee, ciphertext, expires) { Object.assign(this.attempts.get(id), { quote_id: quote, tax_minor: tax,
    gross_minor: fee.grossMinor, fee_minor: fee.feeMinor, basis_points: fee.basisPoints, payload_ciphertext: ciphertext, quote_expires_at: expires, status: 'prepared' }); }
  async claim(id) { const a = this.attempts.get(id); if (a.payment_id || a.status !== 'prepared') return null;
    Object.assign(a, { first_submit_at: new Date().toISOString(), status: 'submitting' }); return clone({ ...a, replayed: false }); }
  async submitted(id, paymentId) { const a = this.attempts.get(id); assert.ok(a.first_submit_at); if (a.payment_id && a.payment_id !== paymentId) throw new FeeError('payment_binding_conflict', 'Synthetic conflict', 409);
    Object.assign(a, { payment_id: paymentId, status: 'pending', payload_ciphertext: null }); return clone(a); }
  async unknown(id) { this.attempts.get(id).status = 'unknown'; }
  async fail(id, issue) { const a = this.attempts.get(id); Object.assign(a, { status: 'failed', issue }); this.store.pending_attempt_id = null; return clone(a); }
  async expirePayload(id) { return this.getAttempt(id); }
  async capture(id, refunded) { const a = this.attempts.get(id); if (!a.counted_at) { this.captures++; a.counted_at = new Date().toISOString();
    this.store.lifetime_minor = (BigInt(this.store.lifetime_minor) + BigInt(a.gross_minor)).toString(); this.store.earned_basis_points = Math.min(this.store.earned_basis_points, a.basis_points); }
    a.refunded_minor = refunded; return clone(a); }
  async recordActualFee(id, fee) { this.attempts.get(id).actual_fee_minor = fee; }
  async settle(id, fee) { const a = this.attempts.get(id); Object.assign(a, { status: 'succeeded', actual_fee_minor: fee }); this.store.pending_attempt_id = null; return clone(a); }
  async review(id, issue) { const a = this.attempts.get(id); Object.assign(a, { status: 'review', issue }); this.store.fee_review_required = true; return clone(a); }
}

function fixture({ trialDays = 0, quantity = 1, priceMinor = '10000', taxMode = 'exclusive', discountPercent = 0, shippingRate = '0', freeOverMinor = '0', deliveryLeadDays, paymentOperation } = {}) {
  const storeId = randomUUID(), ownerId = randomUUID(), offerId = randomUUID(), shippingId = randomUUID(), reviewId = randomUUID();
  const binding = { storeId, ownerId, shopDomain: 'synthetic-subscriptions.myshopify.com', shopId: 'gid://shopify/Shop/1',
    parentAccountId: MERCHANT_WHOP_PARENT, accountId: 'biz_SyntheticChild', email: 'test-owner@example.test', registeredCountry: 'US' };
  const appRow = { id: storeId, owner_id: ownerId, shop_domain: binding.shopDomain, country: 'US', plan: 'premium', consent: true };
  const input = { requestId: randomUUID(), items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity }],
    billing: { email: 'synthetic-buyer@example.test', name: 'Synthetic Buyer', address: { country: 'US', state: 'CA', postal_code: '94105', city: 'Test City', line1: 'SYNTHETIC NONOPERATING ADDRESS' } },
    shippingAddress: { country: 'US', state: 'CA', postal_code: '94105', city: 'Test City', line1: 'SYNTHETIC NONOPERATING ADDRESS' } };
  const shipping = { id: shippingId, version: 1, status: 'configured', config: { currency: 'usd', zones: [{ country: 'US', rateMinor: shippingRate, freeOverMinor }] } };
  const approved = { id: reviewId, store_id: storeId, owner_id: ownerId, shop_domain: binding.shopDomain, shop_id: binding.shopId,
    account_id: binding.accountId, product_id: 'prod_Test', tax_code_id: 'ptc_Test', tax_mode: taxMode, allowed_variants: [input.items[0].variantId],
    shipping_resource_id: shippingId, shipping_version: 1, expires_at: new Date(Date.now() + 3600000).toISOString(), approved_by: ownerId, enabled: true };
  const offer = { id: offerId, store_id: storeId, kind: 'subscription-rule', status: 'active', version: 1, config: { name: 'Synthetic Catalog Subscription',
    cadence: 'monthly', discountPercent, trialDays, productId: 'gid://shopify/Product/1', priceMinor, currency: 'usd', taxMode,
    ...(deliveryLeadDays === undefined ? {} : { deliveryLeadDays }) } };
  const checkouts = new Map(), subscriptions = new Map(), cycles = new Map(), held = new Set(), queue = [], orders = [];
  const retentionAgreements = new Map();
  const provider = new TestProvider();
  if (taxMode === 'inclusive') {
    const baseQuote = provider.fixture.quote.bind(provider.fixture);
    provider.fixture.quote = async (body, key) => { const value = await baseQuote(body, key);
      const subtotal = BigInt(Math.round(body.variant.initial_price * 100));
      value.total = money(subtotal); value.tax_amount = money((subtotal * 8n + 54n) / 108n); Object.assign(provider.fixture.quotes.get(value.id),value); return value; };
  }
  const ledger = new Ledger({ id: storeId, merchant_id: ownerId, shop_domain: binding.shopDomain, account_id: binding.accountId,
    product_id: 'prod_Test', lifetime_minor: '4995000', earned_basis_points: 280 });
  let taxExtra = 0n;
  function createCheckout(clean = input, operation = paymentOperation, offerBound = discountPercent > 0) {
    const id = randomUUID(), expiresAt = new Date(Date.now() + 600000).toISOString();
    const adjusted = discountedGoodsMinor((BigInt(priceMinor) * BigInt(quantity)).toString(), offerDiscountBasisPoints(discountPercent));
    const goods = BigInt(adjusted.goodsMinor), shippingMinor = BigInt(freeOverMinor) > 0n && goods >= BigInt(freeOverMinor) ? 0n : BigInt(shippingRate);
    const price = goods + shippingMinor, tax = (taxMode === 'exclusive' ? (price * 8n + 50n) / 100n : (price * 8n + 54n) / 108n) + taxExtra, gross = price + (taxMode === 'exclusive' ? tax : 0n);
    const catalog = { shop: { id: binding.shopId, domain: binding.shopDomain, currency: 'USD', taxesIncluded: taxMode === 'inclusive', taxShipping: true },
      items: clone(clean.items), variants: [{ id: input.items[0].variantId, productId: offer.config.productId, title: 'Synthetic Product', priceMinor }] };
    const cart = { id, storeId, ownerId, shopDomain: binding.shopDomain, shopId: binding.shopId, accountId: binding.accountId,
      parentAccountId: MERCHANT_WHOP_PARENT, currency: 'usd', priceMinor: price.toString(), grossMinor: gross.toString(), taxMinor: tax.toString(), overrideTaxType: taxMode,
      productId: 'prod_Test', productVerified: true, taxVerified: true, locationVerified: true, billingAddress: clean.billing.address,
      shippingAddress: clean.shippingAddress, expiresAt, reviewId };
    const snapshot = { input: clone(clean), binding: clone(binding), review: clone(approved), catalog, config: { shipping: clone(shipping), plan: 'premium', ...(operation === undefined ? {} : {paymentOperation:operation}), ...(offerBound ? {offerPricing:{offerId:offer.id,offerVersion:offer.version,kind:'subscription-rule',publicationId:null,productId:offer.config.productId,basisPoints:offerDiscountBasisPoints(discountPercent),resourceConfig:clone(offer.config),...adjusted}} : {}) }, cart };
    const row = { id, store_id: storeId, owner_id: ownerId, account_id: binding.accountId, shop_id: binding.shopId, product_id: 'prod_Test',
      provider: 'whop', environment: 'production', api_date: API_VERSION_DATE, parent_account_id: MERCHANT_WHOP_PARENT, payload_version: 1,
      review_id: reviewId, price_minor: price.toString(), gross_minor: gross.toString(), tax_minor: tax.toString(), tax_mode: taxMode, expires_at: expiresAt,
      command_hash: null, snapshot_ciphertext: vault.seal(snapshot, `mulch-shopper-snapshot:${id}`) };
    for (const [domain, value] of Object.entries({ binding: snapshot.binding, review: snapshot.review, catalog, config: snapshot.config })) row[domain === 'catalog' ? 'cart_hash' : `${domain}_hash`] = snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, domain, value);
    checkouts.set(id, row); return clone(row);
  }
  const initial = createCheckout();
  const pool = { async connect() { return { query: pool.query, release() {} }; }, async query(sql, p = []) {
    const q = sql.replace(/\s+/g, ' ').trim(); let rows = [];
    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(q) || q.startsWith('SELECT pg_advisory_xact_lock')) return { rows };
    if (q.includes('pg_try_advisory_lock')) { rows = [{ locked: !held.has(p[0]) }]; if (rows[0].locked) held.add(p[0]); }
    else if (q.includes('pg_advisory_unlock')) held.delete(p[0]);
    else if (q.includes('to_regclass')) rows = [{ migrations: 'm', subscriptions: 's', cycles: 'c', checkouts: 'ch', attempts: 'a', fees: 'f', accounts: 'ac', completion: 'co', orders: 'o', agreements: 'r' }];
    else if (q.includes('FROM mulch_customer_retention_agreements')) rows = [...retentionAgreements.values()].filter(a => a.subscription_id === p[0] && a.cycle_number === p[1]);
    else if (q.includes('FROM mulch_schema_migrations')) rows = [6, 7, 8, 9, 21].map(version => ({ version }));
    else if (q.startsWith('SELECT DISTINCT s.id')) rows = [...subscriptions.values()].filter(s => ['active','trialing'].includes(s.state) && Date.parse(s.next_renewal_at) <= Date.now()
      || [...cycles.values()].some(c => c.subscription_id === s.id && ['submitting', 'pending', 'unknown'].includes(c.state) && c.reconcile_count < 12)).slice(0, 5).map(s => ({ id: s.id }));
    else if (q.startsWith('SELECT s.id,c.id AS cycle_id')) {
      for (const c of cycles.values()) { const s = subscriptions.get(c.subscription_id), a = [...ledger.attempts.values()].find(a => a.command_key === `mulch-checkout-${c.checkout_id}`);
        if (s.account_id === p[0] && a && (a.payment_id === p[1] || a.id === p[2])) rows.push({ id: s.id, cycle_id: c.id, checkout_id: c.checkout_id }); }
    }
    else if (q.includes('FROM mulch_customer_subscriptions')) {
      rows = [...subscriptions.values()].filter(s => q.includes('WHERE id=$1') ? s.id === p[0] : q.includes('customer_subject=$2') ? s.store_id === p[0] && s.customer_subject === p[1] && s.request_id === p[2] : s.store_id === p[0]);
    }
    else if (q.includes('FROM mulch_customer_subscription_cycles')) {
      rows = [...cycles.values()].filter(c => q.includes('WHERE id=$1') ? c.id === p[0] : c.subscription_id === p[0] && (q.includes('cycle_number=$2') ? c.cycle_number === p[1] : c.submission_started_at && ['submitting', 'pending', 'unknown'].includes(c.state)));
    }
    else if (q.includes('FROM mulch_shopper_checkouts')) rows = [...checkouts.values()].filter(c => c.id === p[0]);
    else if (q.includes('FROM mulch_fee_attempts')) rows = [...ledger.attempts.values()].filter(a => a.store_id === p[0] && a.command_key === p[1]);
    else if (q.includes('FROM mulch_merchant_whop_accounts')) rows = [{ store_id: storeId, owner_id: ownerId, shop_domain: binding.shopDomain, shop_id: binding.shopId,
      parent_account_id: MERCHANT_WHOP_PARENT, account_id: binding.accountId, external_id: `mulch-store:${storeId}`, state: 'bound' }];
    else if (q.includes('FROM mulch_app_stores')) rows = [{ id: storeId, owner_id: ownerId, shop_domain: binding.shopDomain }];
    else if (q.startsWith('UPDATE mulch_app_resources')) { if (p[0]===offer.id && p[1]===offer.store_id && p[3]===offer.version) {offer.status=p[2];rows=[{id:offer.id}];} }
    else if (q.includes("FROM mulch_app_resources WHERE store_id=$1")) rows=p[0]===offer.store_id && offer.status==='active'?[offer]:[];
    else if (q.includes('FROM mulch_app_resources')) rows = p[0] === offerId ? [offer] : p[0] === shippingId ? [shipping] : [];
    else if (q.includes('FROM mulch_app_consents')) rows = [{ id: randomUUID() }];
    else if (q.startsWith('INSERT INTO mulch_customer_')) {
      const match = /INSERT INTO (\w+)\(([^)]+)\) VALUES\(([^)]+)\)/.exec(q); assert.ok(match, q);
      const keys = match[2].split(','), values = match[3].split(','); const row = Object.fromEntries(keys.map((k, i) => [k, values[i].startsWith('$') ? p[Number(values[i].slice(1)) - 1] : Number(values[i])]));
      if (match[1] === 'mulch_customer_subscriptions') { row.terms = JSON.parse(row.terms); Object.assign(row, { state: row.state ?? 'enrolled', current_cycle: 0, next_renewal_at: row.next_renewal_at ?? null, canceled_at: null, issue: null }); subscriptions.set(row.id, row); }
      else { Object.assign(row, { state: row.state ?? 'planned', reconcile_count: 0, checkout_id: row.checkout_id ?? null, submission_started_at: null, payment_id: null, attempt_id: null }); cycles.set(row.id, row); }
      rows = [row];
    }
    else if (q.startsWith('UPDATE mulch_shopper_checkouts')) { const c = checkouts.get(p[0]); if (!c.command_hash) Object.assign(c, { engine_input_ciphertext: p[1], command_hash: p[2] }); }
    else if (q.startsWith('UPDATE mulch_customer_subscription_cycles')) {
      const c = cycles.get(p[0]); assert.ok(c, q);
      if (q.includes('reconcile_count=reconcile_count+1')) c.reconcile_count++;
      else if (q.includes('submission_started_at=clock_timestamp()')) { c.submission_started_at ??= new Date().toISOString(); c.state = 'submitting'; if (q.includes('RETURNING id')) rows = [{ id: c.id }]; }
      else if (q.includes('checkout_id=$2')) c.checkout_id ??= p[1];
      else if (q.includes('payment_id=$3')) Object.assign(c, { attempt_id: p[1], payment_id: p[2], state: p[3] });
      else if (q.includes("state='failed'")) Object.assign(c, { state: 'failed', attempt_id: p[1] });
      else if (q.includes("state='paid'")) c.state = 'paid';
      else if (q.includes("state='unknown'")) c.state = 'unknown';
      else assert.fail(q);
    }
    else if (q.startsWith('UPDATE mulch_customer_subscriptions')) {
      const s = subscriptions.get(p[0]); assert.ok(s, q);
      if (q.includes("state='active'")) Object.assign(s, { state: 'active', issue: null, current_cycle: p[1], next_renewal_at: p[2] });
      else if (q.includes("state='review'")) { if (!['canceled', 'failed', 'review'].includes(s.state)) Object.assign(s, { state: 'review', issue: p[1], next_renewal_at: null }); }
      else if (q.includes("state='failed'")) { if (!['canceled', 'failed', 'review'].includes(s.state)) Object.assign(s, { state: 'failed', issue: 'payment_failed', next_renewal_at: null }); }
      else if (q.includes("state='canceled'")) Object.assign(s, { state: 'canceled', next_renewal_at: null });
      else if (q.includes('state=$2')) { s.state = p[1]; s.next_renewal_at = null; if (p[2]) s.canceled_at ??= new Date().toISOString(); }
      else if (q.includes('current_cycle=$2')) { s.current_cycle = p[1]; if (q.includes("WHEN state='trialing'") && s.state === 'trialing') s.state = 'active'; }
      else assert.fail(q);
    } else assert.fail(`Unmocked SQL: ${q}`);
    return { rows: clone(rows), rowCount: rows.length };
  } };
  let customerSubject = 'user_SyntheticBuyer', setupSubject = customerSubject, scopes = true, access = true;
  const customers = { async authenticate() { return { provider: 'whop', subject: customerSubject, accountId: binding.accountId, expiresAt: new Date(Date.now() + 600000).toISOString() }; },
    async authenticateForCheckout(req, expected, context) { assert.ok(context); assert.equal(authorityActive, true);
      assert.ok(checkouts.has(expected.checkoutId)); assert.equal(expected.offerId, offer.id);
      return customers.authenticate(req, expected); } };
  const setupMethods = new Map();
  const subscriptionProvider = { paymentProvider: provider, guard() {}, async permissions(_account, actions) { return { data: actions.map(action => ({ action, granted: scopes })) }; },
    async setupIntent(id) { return { id, account_id: binding.accountId, user: { id: setupSubject }, member_id: 'mber_SyntheticBuyer', status: 'succeeded', payment_method_id: setupMethods.get(id) ?? 'payt_SyntheticCard', payment_method_type: 'card' }; },
    async member(id) { return { id, account_id: binding.accountId, user: { id: setupSubject }, status: 'joined' }; } };
  let authorityActive = false;
  const nativeCounts = [];
  function context() {
    if (!access) throw new FeeError('subscription_required', 'Synthetic expired lease', 402);
    const expiresAt = Date.now() + 24000;
    const count = { reads: 0 }; nativeCounts.push(count);
    const native = { shop: binding.shopDomain, shopId: binding.shopId, deadline: expiresAt, async read() { assert.ok(++count.reads <= 16, 'Preserve existing sixteen-read capability budget'); return { shop: { id: binding.shopId, myshopifyDomain: binding.shopDomain, currencyCode: 'USD', taxesIncluded: taxMode === 'inclusive', taxShipping: true },
      nodes: [{ __typename: 'ProductVariant', id: input.items[0].variantId, price: `${BigInt(priceMinor)/100n}.${String(BigInt(priceMinor)%100n).padStart(2,'0')}`, taxable: true, requiresComponents: false, inventoryItem: { requiresShipping: true },
        product: { id: offer.config.productId, title: 'Synthetic Product', status: 'ACTIVE', requiresSellingPlan: false, sellingPlanGroups: { nodes: [] } } }] }; } };
    const c = { row: clone(appRow), user: { id: ownerId }, binding: { ...binding, expiresAt }, native }; c.assertCurrent = async () => { if (!access) throw new FeeError('subscription_required', 'Synthetic expired lease', 402); await native.read('query Identity'); return c; }; return c;
  }
  const authority = { async context() { return context(); }, async withStore(_id, work) {
    assert.equal(authorityActive, false, 'Native Shopify store ownership lock is not reentrant'); authorityActive = true;
    try { return await work(context()); } finally { authorityActive = false; }
  } };
  const review = { async current() { return clone(approved); }, async verify(_row, cart) { return { approved: true, storeId, ownerId, accountId: binding.accountId, shopId: binding.shopId,
    productId: 'prod_Test', reference: `shopper-review:${cart.reviewId}`, expiresAt: approved.expires_at }; } };
  const shopperCheckout = { configured: true, async rateLimit() {}, async authorize(id, token) { if (token !== 'SYNTHETIC_BUYER_CAPABILITY' || !checkouts.has(id)) throw new FeeError('not_found', 'Synthetic capability missing', 404); return clone(checkouts.get(id)); },
    async create(_storeId, clean) { assert.equal(authorityActive, false, 'Concrete creator must acquire its own nonreentrant Shopify lock'); const old = [...checkouts.values()].find(c => openOrderSnapshot(c, env.PAYLOAD_ENCRYPTION_KEY).input.requestId === clean.requestId); return { id: old?.id ?? createCheckout(clean).id }; },
    async createWithOffer(storeId, clean, selector) {
      if (selector.offerId !== offer.id || selector.offerVersion !== offer.version || offer.status !== 'active') throw new FeeError('shopper_offer_changed', 'Synthetic changed publication',409);
      assert.deepEqual(Object.keys(selector).sort(), ['offerId','offerVersion']);
      assert.equal(storeId, binding.storeId); assert.equal(authorityActive, false);
      const old = [...checkouts.values()].find(c => openOrderSnapshot(c, env.PAYLOAD_ENCRYPTION_KEY).input.requestId === clean.requestId);
      return { id: old?.id ?? createCheckout(clean, ledger.paymentAuthorization ? 'subscription' : paymentOperation, true).id };
    },
    async pay(id, _token, value) { assert.equal(authorityActive, false, 'Concrete payer must acquire its own nonreentrant Shopify lock'); const row = checkouts.get(id), snapshot = openOrderSnapshot(row, env.PAYLOAD_ENCRYPTION_KEY);
      const intent = { credential: value.confirmationToken, orderReference: `mulch-checkout:${id}`, priceMinor: snapshot.cart.priceMinor,
        expectedGrossMinor: snapshot.cart.grossMinor, expectedTaxMinor: snapshot.cart.taxMinor, taxTreatment: snapshot.cart.overrideTaxType,
        billingAddress: snapshot.cart.billingAddress, shippingAddress: snapshot.cart.shippingAddress };
      row.command_hash = snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'engine-command', intent);
      const operation = snapshot.config.offerPricing?.kind === 'subscription-rule' ? 'subscription' : snapshot.config.paymentOperation ?? 'one_time';
      return new FeeEngine({ repository: ledger, adapter: new WhopPaymentAdapter({ provider, env: { PUBLIC_APP_ORIGIN: env.APP_ORIGIN } }), vault,
        paymentOperation: operation, paymentBinding: { ownerId, shopId: binding.shopId, shopDomain: binding.shopDomain,
          parentAccountId: MERCHANT_WHOP_PARENT, accountId: binding.accountId, productId: row.product_id, reviewId,
          shippingResourceId: shipping.id, shippingVersion: shipping.version } })
        .charge(storeId, `mulch-checkout-${id}`, intent, { requestHash: row.command_hash }); } };
  shopperCheckout.payWithSavedMethod = async (id, token, auth) => {
    assert.equal(authorityActive, false, 'Private payer owns its own nonreentrant Shopify lock');
    await shopperCheckout.authorize(id, token);
    return authority.withStore(storeId, async context => {
      const row = checkouts.get(id), snapshot = openOrderSnapshot(row, env.PAYLOAD_ENCRYPTION_KEY);
      const verifyBuyer = () => auth.verifyBuyer(context), proof = await verifyBuyer();
      const intent = { credential: auth.credential, savedBuyer: proof, orderReference: `mulch-checkout:${id}`,
        priceMinor: snapshot.cart.priceMinor, expectedGrossMinor: snapshot.cart.grossMinor, expectedTaxMinor: snapshot.cart.taxMinor,
        taxTreatment: snapshot.cart.overrideTaxType, billingAddress: snapshot.cart.billingAddress, shippingAddress: snapshot.cart.shippingAddress };
      row.command_hash = snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'engine-command', intent);
      row.engine_input_ciphertext = vault.seal(intent, `mulch-shopper-command:${id}`);
      const guarded = { quote: async (...args) => { await verifyBuyer(); const result = await provider.quote(...args); await verifyBuyer(); return result; },
        createPayment: async (...args) => { await verifyBuyer(); return provider.createPayment(...args); },
        payment: provider.payment.bind(provider), applicationFee: provider.applicationFee.bind(provider) };
      return new FeeEngine({ repository: ledger, adapter: createCustomerUpsellPaymentAdapter({ provider: guarded,
        env: { PUBLIC_APP_ORIGIN: env.APP_ORIGIN }, serverAuthorization: { credential: auth.credential, verifyBuyer } }), vault,
        paymentOperation: 'subscription', paymentBinding: { ownerId, shopId: binding.shopId, shopDomain: binding.shopDomain,
          parentAccountId: MERCHANT_WHOP_PARENT, accountId: binding.accountId, productId: row.product_id, reviewId,
          shippingResourceId: shipping.id, shippingVersion: shipping.version } })
        .charge(storeId, `mulch-checkout-${id}`, intent, { requestHash: row.command_hash });
    });
  };
  const shopperOrders = { async complete(id) { const row = checkouts.get(id), a = [...ledger.attempts.values()].find(a => a.command_key === `mulch-checkout-${id}`);
    verifyCapturedCheckout(row, a, ledger.store); const payload = buildShopperOrderPayload(row, a, openOrderSnapshot(row, env.PAYLOAD_ENCRYPTION_KEY));
    if (!orders.some(v => v.id === id)) orders.push({ id, payload }); return { state: 'recorded' }; } };
  const options = { pool, env, models: { fees: { repository: ledger }, async storeRow() { if (!access) throw new FeeError('subscription_required','Synthetic expired lease',402); return clone(appRow); } }, provider, shopperCheckout,
    shopperOrders, customers, authority, review, subscriptionProvider, completion: { async enqueueCheckout(id) { queue.push(id); return true; } } };
  const controller = createCustomerSubscriptions(options);
  const req = { headers: { 'x-mulch-checkout-token': 'SYNTHETIC_BUYER_CAPABILITY' } };
  const terms = customerSubscriptionTerms(offer, initial, openOrderSnapshot(initial, env.PAYLOAD_ENCRYPTION_KEY));
  return { options, controller, provider, ledger, pool, appRow, binding, offer, initial, req, subscriptions, cycles, checkouts, orders, queue, terms, nativeCounts, approved, retentionAgreements,
    setTaxExtra(v) { taxExtra = BigInt(v); },
    setSetupMethod(id, paymentMethodId) { setupMethods.set(id, paymentMethodId); },
    setCustomer(v) { customerSubject = v; }, setSetup(v) { setupSubject = v; }, setScopes(v) { scopes = v; }, setAccess(v) { access = v; } };
}
async function http(f, work) {
  const server = createServer((req, res) => { const url = new URL(req.url, env.APP_ORIGIN); void f.controller.handle(req, res, url, {
    session: { user: { id: f.appRow.owner_id } }, row: f.appRow }).then(handled => { if (!handled) res.writeHead(404).end(); }).catch(error => errorResponse(res, error)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { Origin: env.APP_ORIGIN,
      'x-mulch-checkout-token': 'SYNTHETIC_BUYER_CAPABILITY', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, data: await r.json() };
  };
  try { return await work(request); } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
async function enroll(f, request) {
  const terms = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}`); assert.equal(terms.status, 200);
  const body = { requestId: randomUUID(), checkoutId: f.initial.id, offerId: f.offer.id, setupIntentId: 'sint_SyntheticSetup', termsHash: terms.data.termsHash, accepted: true, allowOffSession: true };
  const result = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body }); assert.equal(result.status, 201, JSON.stringify(result));
  return { id: result.data.id, body, result };
}
async function started(f, request) { const enrollment = await enroll(f, request); const result = await request(`/api/customer-subscriptions/${enrollment.id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(enrollment.id).terms_hash } });
  assert.equal(result.status, 200); assert.equal(result.data.state, 'active', JSON.stringify(result)); return enrollment; }

test('unconfigured construction, worker and unknown paths do no provider/database work', async () => {
  let calls = 0; const c = createCustomerSubscriptions({ pool: { query() { calls++; throw Error('private database secret'); } } });
  assert.equal(c.configured, false); assert.equal(c.startWorker(), false); assert.equal(await c.ready(), false); assert.equal(await c.drain(), 0);
  assert.equal(await c.handle({}, {}, new URL('https://example.test/api/unrelated')), false); assert.equal(calls, 0); await c.stopWorker();
});
test('public matcher is limited to supported namespace paths', () => {
  for (const path of ['/api/stores/1/customer-subscriptions', '/api/shopper/checkouts/1', '/api/customer-portal', '/api/customer-subscriptions/1/refund', '/api/customer-subscriptions/1/resume']) assert.equal(matchesCustomerSubscriptionsPublic(path), false);
  for (const path of ['/api/customer-subscriptions/enrollments', '/api/customer-subscriptions/1', '/api/customer-subscriptions/1/cancel', '/api/customer-subscriptions/checkouts/1/offers/2']) assert.equal(matchesCustomerSubscriptionsPublic(path), true);
});
test('missing optional schema fails closed without selecting subscription tables', async () => {
  let queries = 0; assert.equal(await customerSubscriptionsSchemaReady({ async query(sql) { queries++; assert.ok(sql.includes('to_regclass')); return { rows: [{}] }; } }), false); assert.equal(queries, 1);
});
test('terms preserve exact catalog money and explicitly reject unbound discounts or price mismatches', () => {
  const f = fixture(); assert.equal(f.terms.grossMinor, '10800'); assert.equal(f.terms.billingPeriodDays, 30); assert.equal(f.terms.failedPaymentRetries, false);
  for (const change of [{ discountPercent: 5 }, { priceMinor: '9000' }]) { const offer = clone(f.offer); Object.assign(offer.config, change); assert.throws(() => customerSubscriptionTerms(offer, f.initial, openOrderSnapshot(f.initial, env.PAYLOAD_ENCRYPTION_KEY))); }
});
test('real shared engine enrolls, verifies initial payment/order and charges whole crossing renewal at lower rate', async () => {
  const f = fixture(); await http(f, async request => {
    const { id } = await started(f, request); assert.equal(f.provider.fixture.chargeCount, 1); assert.equal(f.ledger.captures, 1);
    const first = [...f.ledger.attempts.values()][0]; assert.equal(first.basis_points, 150); assert.equal(first.fee_minor, '162');
    f.ledger.store.lifetime_minor = '24995000'; f.subscriptions.get(id).next_renewal_at = new Date(Date.now() - 1000).toISOString();
    const result = await f.controller.processSubscription(id); assert.equal(result.state, 'active', JSON.stringify(result)); assert.equal(result.currentCycle, 1);
    assert.equal(f.provider.fixture.chargeCount, 2); const second = [...f.ledger.attempts.values()][1]; assert.equal(second.basis_points, 50); assert.equal(second.fee_minor, '54');
    const body = f.provider.fixture.paymentCalls[1].body; assert.equal(body.off_session, true); assert.equal(body.member_id, 'mber_SyntheticBuyer');
    assert.equal(body.payment_method_id, 'payt_SyntheticCard'); assert.equal(Object.hasOwn(body, 'confirmation_token'), false);
    assert.equal(f.orders.length, 2); assert.equal(f.orders[1].payload.options.inventoryBehaviour, 'DECREMENT_OBEYING_POLICY');
    assert.equal(f.orders[1].payload.order.transactions[0].amountSet.shopMoney.amount, '108.00'); assert.ok(f.queue.length >= 2);
    await f.controller.processSubscription(id); assert.equal(f.provider.fixture.chargeCount, 2); assert.equal(f.ledger.captures, 2);
  });
});
test('enrollment replay is idempotent after cart expiry and changed command is rejected', async () => {
  const f = fixture(); await http(f, async request => { const e = await enroll(f, request); f.checkouts.get(f.initial.id).expires_at = new Date(0).toISOString();
    const replay = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: e.body }); assert.equal(replay.status, 201); assert.equal(replay.data.id, e.id); assert.equal(f.subscriptions.size, 1);
    const bad = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: { ...e.body, setupIntentId: 'sint_Changed' } }); assert.equal(bad.status, 409); assert.equal(f.provider.fixture.chargeCount, 0); });
});
test('genuine subject/setup/account binding and scope denials never enroll or charge', async () => {
  for (const scenario of ['subject', 'scope']) { const f = fixture(); await http(f, async request => {
    const terms = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}`);
    if (scenario === 'subject') f.setSetup('user_OtherCustomer'); else f.setScopes(false);
    const result = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: { requestId: randomUUID(), checkoutId: f.initial.id, offerId: f.offer.id,
      setupIntentId: 'sint_SyntheticSetup', termsHash: terms.data.termsHash, accepted: true, allowOffSession: true } });
    assert.ok([409, 503].includes(result.status)); assert.equal(f.subscriptions.size, 0); assert.equal(f.provider.fixture.chargeCount, 0);
  }); }
});
test('customer read/cancel/pause require genuine durable subject, not email-only possession', async () => {
  const f = fixture(); await http(f, async request => { const { id } = await started(f, request); f.setCustomer('user_ForeignBuyer');
    assert.equal((await request(`/api/customer-subscriptions/${id}`)).status, 404);
    assert.equal((await request(`/api/customer-subscriptions/${id}/cancel`, { method: 'POST', body: { confirmed: true } })).status, 404);
    f.setCustomer('user_SyntheticBuyer'); assert.equal((await request(`/api/customer-subscriptions/${id}/pause`, { method: 'POST', body: { confirmed: true } })).data.state, 'paused');
    await f.controller.drain(); assert.equal(f.provider.fixture.chargeCount, 1);
    assert.equal((await request(`/api/customer-subscriptions/${id}/cancel`, { method: 'POST', body: { confirmed: true } })).data.state, 'canceled');
  });
});
test('ambiguous renewal is never reposted; verified payment event binds original truth and completes once', async () => {
  const f = fixture(); await http(f, async request => { const { id } = await started(f, request);
    f.subscriptions.get(id).next_renewal_at = new Date(Date.now() - 500).toISOString(); f.provider.fixture.failOnce = true;
    await f.controller.processSubscription(id); assert.equal(f.provider.fixture.chargeCount, 2);
    const a = [...f.ledger.attempts.values()][1], native = [...f.provider.fixture.payments.values()][1]; assert.equal(a.payment_id, undefined);
    await f.controller.processSubscription(id); assert.equal(f.provider.fixture.paymentCalls.length, 2);
    const result = await f.controller.paymentEvent({ type: 'payment.succeeded', paymentId: native.id, accountId: f.binding.accountId, attemptId: a.id, storeId: f.appRow.id });
    assert.equal(result.state, 'active'); assert.equal(f.ledger.captures, 2); assert.equal(f.orders.length, 2);
    await f.controller.paymentEvent({ type: 'payment.succeeded', paymentId: native.id, accountId: f.binding.accountId, attemptId: a.id, storeId: f.appRow.id });
    assert.equal(f.provider.fixture.paymentCalls.length, 2); assert.equal(f.ledger.captures, 2);
  });
});
test('event notification never substitutes for native original account, quote or metadata truth', async () => {
  const f = fixture(); await http(f, async request => { const { id } = await started(f, request); f.subscriptions.get(id).next_renewal_at = new Date(Date.now() - 500).toISOString(); f.provider.fixture.failOnce = true;
    await f.controller.processSubscription(id); const a = [...f.ledger.attempts.values()][1], p = [...f.provider.fixture.payments.values()][1]; p.account_id = 'biz_ForeignChild';
    await assert.rejects(() => f.controller.paymentEvent({ type: 'payment.succeeded', paymentId: p.id, accountId: f.binding.accountId, attemptId: a.id }), e => e.code === 'customer_subscription_identity_changed');
    assert.equal(a.payment_id, undefined); assert.equal(f.ledger.captures, 1); assert.equal(f.orders.length, 1);
  });
});
test('failed renewal is terminal with no retries or dunning', async () => {
  const f = fixture(); await http(f, async request => { const { id } = await started(f, request); f.subscriptions.get(id).next_renewal_at = new Date(Date.now() - 500).toISOString();
    const original = f.provider.createPayment.bind(f.provider); f.provider.createPayment = async (...args) => { const p = await original(...args); p.status = 'uncollectible'; p.paid_at = null; return p; };
    const result = await f.controller.processSubscription(id); assert.equal(result.state, 'failed'); assert.equal(f.provider.fixture.chargeCount, 2);
    await f.controller.processSubscription(id); await f.controller.drain(); assert.equal(f.provider.fixture.paymentCalls.length, 2); assert.equal(f.orders.length, 1);
  });
});
test('fee collection mismatch and expired merchant authority fail closed before any future renewal', async () => {
  for (const mode of ['fee', 'access']) { const f = fixture(); await http(f, async request => { const { id } = await started(f, request); f.subscriptions.get(id).next_renewal_at = new Date(Date.now() - 500).toISOString();
    if (mode === 'fee') f.provider.fixture.feeDifference = 1n; else f.setAccess(false);
    await f.controller.processSubscription(id); assert.equal(f.subscriptions.get(id).state, 'review');
    const calls = f.provider.fixture.paymentCalls.length; await f.controller.drain(); assert.equal(f.provider.fixture.paymentCalls.length, calls); assert.equal(calls, mode === 'fee' ? 2 : 1);
  }); }
});
test('HTTP origin, consent, Premium and error sanitation gates remain explicit', async () => {
  const f = fixture(); await http(f, async request => {
    const result = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: {}, headers: { Origin: 'https://foreign.example.test' } }); assert.equal(result.status, 403);
    const bad = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: { requestId: randomUUID(), checkoutId: f.initial.id, offerId: f.offer.id, setupIntentId: 'sint_SyntheticSetup', termsHash: '1'.repeat(64), accepted: false, allowOffSession: true } }); assert.equal(bad.status, 400);
    f.appRow.plan = 'standard'; const status = await request(`/api/stores/${f.appRow.id}/customer-subscriptions`); assert.equal(status.status, 403);
    assert.equal(f.provider.fixture.chargeCount, 0);
  });
});
test('all existing payment approval flags and dedicated key isolation are required', async () => {
  const f = fixture(); for (const change of [{ WHOP_ENVIRONMENT: 'sandbox' }, { WHOP_API_KEY: env.MULCH_BILLING_API_KEY }, { PAYLOAD_ENCRYPTION_KEY: '0'.repeat(64) },
    ...['LIVE_PAYMENT_ACTIVATION_APPROVED', 'TAX_INCLUSIVE_SANDBOX_VERIFIED', 'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE', 'BUYER_FEES_DISABLED_VERIFIED'].map(k => ({ [k]: 'false' }))]) {
    const c = createCustomerSubscriptions({ ...f.options, env: { ...env, ...change } }); assert.equal(c.configured, false); assert.equal(await c.ready(), false);
  }
});
test('pinned helper only issues scoped GET reads and cannot silently switch provider credentials', async () => {
  const p = new TestProvider(), calls = []; const helper = createCustomerSubscriptionProvider({ paymentProvider: p, env: {...env,MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY:'SYNTHETIC_SEPARATE_READER_ONLY'}, fetcher: async (url, init) => { calls.push({ url, init }); return { ok: true, async json() { return String(url).endsWith('/accounts/me') ? {id:MERCHANT_WHOP_PARENT} : { data: [] }; } }; } });
  await helper.permissions('biz_SyntheticChild', CUSTOMER_SUBSCRIPTION_SCOPES); await helper.setupIntent('sint_SyntheticSetup'); await helper.member('mber_SyntheticBuyer');
  assert.equal(calls.length, 5); assert.ok(calls.every(c => c.init.method === 'GET' && c.init.headers['Api-Version-Date'] === (c.url.endsWith('/accounts/me')?'2026-12-01':API_VERSION_DATE)));
  await assert.rejects(() => helper.permissions(MERCHANT_WHOP_PARENT, CUSTOMER_SUBSCRIPTION_SCOPES));
  const other = createCustomerSubscriptionProvider({ paymentProvider: p, env: { ...env, WHOP_API_KEY: 'DIFFERENT_TEST_ONLY' }, fetcher: () => assert.fail('Must not call') }); await assert.rejects(() => other.member('mber_SyntheticBuyer'));
});
test('saved-method adapter cannot introduce arbitrary credentials or use email as identity', () => {
  const adapter = new CustomerSubscriptionPaymentAdapter({ provider: null });
  for (const credential of ['ctok_WrongMode', { email: 'buyer@example.test' }, { memberId: 'mber_Buyer', paymentMethodId: 'payt_Card', offSession: 'true' }]) assert.throws(() => adapter.validateIntent({ credential }));
});
test('additive migration pins durable identities, immutable terms, finite cycles and deletion protection', async () => {
  const sql = await readFile(new URL('../migrations/009_customer_subscriptions.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mulch_customer_subscriptions/); assert.match(sql, /UNIQUE\(store_id,customer_subject,request_id\)/);
  assert.match(sql, /CHECK \(reconcile_count BETWEEN 0 AND 12\)/); assert.match(sql, /CHECK \(cycle_number BETWEEN 0 AND 120\)/);
  assert.match(sql, /BEFORE UPDATE OR DELETE/); assert.match(sql, /ON DELETE RESTRICT/); assert.doesNotMatch(sql, /GRANT |TRUNCATE |DELETE FROM|ALTER TABLE mulch_(fee|shopper)/i);
});

test('pending initial payment reaches bounded review without any payment retry', async () => {
  const f = fixture(); f.provider.fixture.pending = true;
  await http(f, async request => {
    const { id } = await enroll(f, request);
    const result = await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } });
    assert.equal(result.status, 200); assert.equal(result.data.state, 'enrolled');
    for (let i = 0; i < 12; i++) await f.controller.processSubscription(id);
    assert.equal(f.subscriptions.get(id).state, 'review'); assert.equal(f.subscriptions.get(id).issue, 'reconciliation_exhausted');
    assert.equal([...f.cycles.values()][0].reconcile_count, 12); assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal(f.orders.length, 0);
  });
});
test('canceling an in-flight payment stops future cycles but still completes the paid original order', async () => {
  const f = fixture(); f.provider.fixture.pending = true;
  await http(f, async request => {
    const { id } = await enroll(f, request);
    await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } });
    assert.equal((await request(`/api/customer-subscriptions/${id}/cancel`, { method: 'POST', body: { confirmed: true } })).data.state, 'canceling');
    const payment = [...f.provider.fixture.payments.values()][0]; payment.status = 'paid'; payment.paid_at = new Date().toISOString();
    const result = await f.controller.processSubscription(id); assert.equal(result.state, 'canceled'); assert.equal(f.orders.length, 1);
    assert.equal(result.nextRenewalAt, null); await f.controller.drain(); assert.equal(f.provider.fixture.paymentCalls.length, 1);
  });
});
test('missed renewal window never produces catchup charges or resets earned rates', async () => {
  const f = fixture(); await http(f, async request => {
    const { id } = await started(f, request); f.subscriptions.get(id).next_renewal_at = new Date(Date.now() - 2 * 86400000).toISOString();
    const result = await f.controller.processSubscription(id); assert.equal(result.state, 'review'); assert.equal(result.issue, 'missed_renewal_window');
    assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal(f.ledger.store.earned_basis_points, 150);
  });
});

test('drafts cannot enroll or appear in buyer discovery; explicit publication preserves the current content version',async()=>{
 const f=fixture();f.offer.status='draft';await http(f,async request=>{
  assert.equal((await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}`)).status,404);
  assert.deepEqual((await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers`)).data.offers,[]);
  const path=`/api/stores/${f.appRow.id}/customer-subscriptions/offers/${f.offer.id}/publish`;
  assert.equal((await request(path,{method:'POST',body:{version:1,confirmed:false}})).status,400);
  const publication=await request(path,{method:'POST',body:{version:1,confirmed:true}});assert.equal(publication.status,200);assert.equal(publication.data.published,true);assert.equal(f.offer.version,1);
  const found=await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers`);assert.equal(found.data.offers.length,1);assert.equal(found.data.offers[0].offerId,f.offer.id);assert.ok(!JSON.stringify(found.data).includes('SYNTHETIC_BUYER_CAPABILITY'));
  assert.equal((await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}`)).data.terms.shippingMinor,'0');
 });assert.equal(f.provider.fixture.payments.size,0);
});
test('edited drafts require explicit current-version publication and unpublication stops only new offer discovery',async()=>{
 const f=fixture();await http(f,async request=>{const base=`/api/stores/${f.appRow.id}/customer-subscriptions/offers/${f.offer.id}`;
  f.offer.version=2;f.offer.status='draft';assert.equal((await request(base+'/publish',{method:'POST',body:{version:1,confirmed:true}})).status,409);
  assert.equal((await request(base+'/publish',{method:'POST',body:{version:2,confirmed:true}})).status,200);
  assert.equal((await request(base+'/unpublish',{method:'POST',body:{version:2,confirmed:true}})).data.published,false);
  assert.deepEqual((await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers`)).data.offers,[]);
 });assert.equal(f.provider.fixture.payments.size,0);
});
test('publication cannot bypass the fresh paid owner or Premium gate',async()=>{
 const f=fixture();f.setAccess(false);await assert.rejects(f.controller.publishOffer({user:{id:f.appRow.owner_id}},f.appRow,f.offer.id,'publish',{version:1,confirmed:true}));
 f.setAccess(true);f.appRow.plan='standard';await assert.rejects(f.controller.publishOffer({user:{id:f.appRow.owner_id}},f.appRow,f.offer.id,'publish',{version:1,confirmed:true}));
 assert.equal(f.provider.fixture.payments.size,0);
});
const readerEnv={...env,MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY:'SYNTHETIC_SEPARATE_READER_ONLY'};
test('saved-method reads never reuse the shopper, billing or onboarding key',async()=>{
 for(const value of [undefined,env.WHOP_API_KEY,env.MULCH_BILLING_API_KEY,env.MULCH_MERCHANT_WHOP_API_KEY]){
  let count=0;const native=createCustomerSubscriptionProvider({paymentProvider:new WhopProvider(env),env:{...env,MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY:value},fetcher:async()=>{count++;assert.fail('No network expected');}});
  assert.equal(native.configured,false);await assert.rejects(native.setupIntent('sint_Fixture'));assert.equal(count,0);
 }
});
test('a reader for a different parent is rejected before child reads',async()=>{
 const calls=[];const native=createCustomerSubscriptionProvider({paymentProvider:new WhopProvider(readerEnv),env:readerEnv,fetcher:async(url,init)=>{calls.push({url,init});return new Response(JSON.stringify({id:'biz_WrongParent'}));}});
 await assert.rejects(native.member('mber_Fixture'));assert.equal(calls.length,1);assert.match(calls[0].url,/accounts\/me$/);assert.equal(calls[0].init.headers['Api-Version-Date'],'2026-12-01');
});
test('read-only and payment permissions use distinct credentials with exact pinned GETs',async()=>{
 const calls=[];const native=createCustomerSubscriptionProvider({paymentProvider:new WhopProvider(readerEnv),env:readerEnv,fetcher:async(url,init)=>{calls.push({url,init});const u=new URL(url);return new Response(JSON.stringify(u.pathname.endsWith('/accounts/me')?{id:MERCHANT_WHOP_PARENT}:u.pathname.endsWith('/permissions')?{data:u.searchParams.get('actions').split(',').map(action=>({action,granted:true}))}:{id:'sint_Fixture'}));}});
 assert.equal((await native.permissions('biz_ChildFixture',CUSTOMER_SUBSCRIPTION_SCOPES)).data.length,4);await native.setupIntent('sint_Fixture');
 for(const call of calls){assert.equal(call.init.method,'GET');if(call.url.includes('actions=payment%3Acharge'))assert.equal(call.init.headers.Authorization,`Bearer ${env.WHOP_API_KEY}`);else assert.equal(call.init.headers.Authorization,`Bearer ${readerEnv.MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY}`);}
 assert.equal(calls.filter(c=>c.url.endsWith('/accounts/me')).length,1);
});


test('public pause cannot undo an in-flight cancellation or invent new renewal authority', async () => {
  const f = fixture(); f.provider.fixture.pending = true;
  await http(f, async request => {
    const { id } = await enroll(f, request);
    await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } });
    const cancel = await request(`/api/customer-subscriptions/${id}/cancel`, { method: 'POST', body: { confirmed: true } });
    assert.equal(cancel.data.state, 'canceling'); const canceledAt = f.subscriptions.get(id).canceled_at;
    const pause = await request(`/api/customer-subscriptions/${id}/pause`, { method: 'POST', body: { confirmed: true } });
    assert.equal(pause.status, 409); assert.equal(pause.data.error, 'customer_subscription_cancellation_pending');
    assert.equal(f.subscriptions.get(id).state, 'canceling'); assert.equal(f.subscriptions.get(id).canceled_at, canceledAt);
    assert.equal(f.subscriptions.get(id).next_renewal_at, null);
    const replay = await request(`/api/customer-subscriptions/${id}/cancel`, { method: 'POST', body: { confirmed: true } });
    assert.equal(replay.data.state, 'canceling'); assert.equal(f.provider.fixture.paymentCalls.length, 1);
    const payment = [...f.provider.fixture.payments.values()][0]; payment.status = 'paid'; payment.paid_at = new Date().toISOString();
    assert.equal((await f.controller.processSubscription(id)).state, 'canceled'); assert.equal(f.orders.length, 1);
  });
});

// Deterministic application clock only; no waiting, scheduler setup or native IO.
async function withCycleClock(f, id, work, offset = 1000) {
  const original = Date.now, due = Date.parse(f.subscriptions.get(id).next_renewal_at);
  Date.now = () => due + offset;
  f.approved.expires_at = new Date(Date.now() + 3600000).toISOString();
  try { return await work(); } finally { Date.now = original; }
}
test('trial enrollment creates no payment, no fake paid cycle/order and does not reuse expired entry pricing', async () => {
  const f = fixture({ trialDays: 7 }); await http(f, async request => {
    const { id } = await enroll(f, request), row = f.subscriptions.get(id), first = [...f.cycles.values()][0];
    assert.equal(row.state, 'trialing'); assert.equal(first.state, 'trial');
    assert.equal(first.checkout_id, null); assert.equal(first.payment_id, null); assert.equal(first.attempt_id, null);
    assert.equal(Date.parse(row.trial_ends_at) - Date.parse(row.accepted_at), 7 * 86400000);
    assert.equal(f.provider.fixture.paymentCalls.length, 0); assert.equal(f.ledger.attempts.size, 0); assert.equal(f.orders.length, 0);
    const start = await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } });
    assert.equal(start.status, 409); assert.equal(f.subscriptions.get(id).state, 'trialing'); await f.controller.drain(); assert.equal(f.provider.fixture.paymentCalls.length, 0);
    // Original short lease is naturally expired under the advanced trial clock.
    await withCycleClock(f, id, async () => {
      const result = await f.controller.processSubscription(id); assert.equal(result.state, 'active', JSON.stringify(result));
      assert.equal(result.currentCycle, 1); assert.equal(f.orders.length, 1); assert.equal(f.provider.fixture.paymentCalls.length, 1);
      const paid = [...f.cycles.values()].find(c => c.cycle_number === 1);
      assert.equal(paid.state, 'paid'); assert.notEqual(paid.checkout_id, f.initial.id);
      assert.equal(Date.parse(result.nextRenewalAt), Date.parse(row.trial_ends_at) + 30 * 86400000);
      assert.equal(f.provider.fixture.paymentCalls[0].body.off_session, true); assert.equal(first.state, 'trial');
      await f.controller.processSubscription(id); assert.equal(f.provider.fixture.paymentCalls.length, 1);
    });
  });
});
test('trial first charge and renewal use real tax-inclusive gross tiers and exact fee rounding for reviewed quantity', async () => {
  for (const taxMode of ['exclusive','inclusive']) {
    const f = fixture({ trialDays: 2, priceMinor: '201', quantity: 3, taxMode }); await http(f, async request => {
      const { id } = await enroll(f, request); assert.equal(f.terms.quantity, 3); assert.equal(f.terms.goodsMinor, '603');
      f.ledger.store.lifetime_minor = '4999900';
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id); assert.equal(result.state, 'active', JSON.stringify(result));
        const first = [...f.ledger.attempts.values()][0]; assert.equal(first.basis_points, 150);
        assert.equal(first.gross_minor, taxMode === 'exclusive' ? '651' : '603');
        assert.equal(first.tax_minor, taxMode === 'exclusive' ? '48' : '45'); assert.equal(first.fee_minor, taxMode === 'exclusive' ? '10' : '9');
      });
      f.ledger.store.lifetime_minor = '24999950';
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id); assert.equal(result.currentCycle, 2, JSON.stringify(result));
        const renewal = [...f.ledger.attempts.values()][1]; assert.equal(renewal.basis_points, 50); assert.equal(renewal.fee_minor, '3');
        assert.equal(f.orders.length, 2); assert.equal(f.orders[0].payload.order.lineItems[0].quantity, 3);
        assert.equal(f.orders[0].payload.order.transactions[0].amountSet.shopMoney.amount, taxMode === 'exclusive' ? '6.51' : '6.03');
      });
    });
  }
});
test('trial pause or cancel stops expiry collection and never creates orders or charges', async () => {
  for (const action of ['pause','cancel']) {
    const f = fixture({ trialDays: 3 }); await http(f, async request => {
      const { id } = await enroll(f, request), due = f.subscriptions.get(id).next_renewal_at;
      const result = await request(`/api/customer-subscriptions/${id}/${action}`, { method: 'POST', body: { confirmed: true } });
      assert.equal(result.data.state, action === 'pause' ? 'paused' : 'canceled');
      const original = Date.now; Date.now = () => Date.parse(due) + 1000;
      try { await f.controller.processSubscription(id); await f.controller.drain(); } finally { Date.now = original; }
      assert.equal(f.provider.fixture.paymentCalls.length, 0); assert.equal(f.orders.length, 0); assert.equal(f.cycles.size, 1);
    });
  }
});
test('declined or unknown first post-trial submission has no duplicate charge/order and no dunning', async () => {
  for (const scenario of ['decline','unknown']) {
    const f = fixture({ trialDays: 1 }); await http(f, async request => {
      const { id } = await enroll(f, request);
      if (scenario === 'unknown') f.provider.fixture.failOnce = true;
      else { const original = f.provider.createPayment.bind(f.provider); f.provider.createPayment = async (...args) => {
        const payment = await original(...args); payment.status = 'uncollectible'; payment.paid_at = null; return payment;
      }; }
      await withCycleClock(f, id, async () => {
        await f.controller.processSubscription(id);
        for (let i = 0; i < 15; i++) await f.controller.processSubscription(id);
        assert.equal(f.subscriptions.get(id).state, scenario === 'decline' ? 'failed' : 'review');
        assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal(f.orders.length, 0); assert.equal(f.ledger.captures, 0);
      });
    });
  }
});
test('changed tax or expired trial window requires review before the first real payment', async () => {
  for (const scenario of ['tax','late']) {
    const f = fixture({ trialDays: 1 }); await http(f, async request => {
      const { id } = await enroll(f, request); if (scenario === 'tax') f.setTaxExtra(1);
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id);
        assert.equal(result.state, 'review'); assert.equal(result.issue, scenario === 'tax' ? 'renewal_terms_changed' : 'missed_renewal_window');
        assert.equal(f.provider.fixture.paymentCalls.length, 0); assert.equal(f.orders.length, 0);
      }, scenario === 'late' ? 2 * 86400000 : 1000);
    });
  }
});
test('offer terms require exact aggregate discounted snapshot proof and reject mixed carts', () => {
  const f = fixture({ priceMinor: '201', quantity: 3 }), snapshot = openOrderSnapshot(f.initial, env.PAYLOAD_ENCRYPTION_KEY);
  const offer = clone(f.offer); offer.config.discountPercent = 50;
  assert.throws(() => customerSubscriptionTerms(offer, f.initial, snapshot), e => e.code === 'customer_subscription_discount_checkout_required');
  // The common contract owns snapshot encryption/native verification. This pure
  // terms fixture is not a native or complete discounted-order proof.
  snapshot.input.items.push({variantId:'gid://shopify/ProductVariant/2',quantity:1});
  assert.throws(() => customerSubscriptionTerms(offer, f.initial, snapshot), e => e.code === 'customer_subscription_offer_mismatch');
});

test('discounted first-cycle and renewal preserve exact aggregate rounding, tax, shipping threshold and fee tiers', async () => {
  for (const taxMode of ['exclusive','inclusive']) {
    const f = fixture({ priceMinor: '201', quantity: 3, discountPercent: 50, taxMode, shippingRate: '25', freeOverMinor: '500' });
    await http(f, async request => {
      f.ledger.store.lifetime_minor = '4999990'; const { id } = await started(f, request);
      const row = f.subscriptions.get(id), first = [...f.ledger.attempts.values()][0];
      assert.equal(row.terms.discountRounding, 'aggregate-discount-half-up'); assert.equal(row.terms.discountMinor, '302');
      assert.equal(row.terms.goodsMinor, '301'); assert.equal(row.terms.shippingMinor, '25'); assert.equal(row.terms.priceMinor, '326');
      assert.equal(first.gross_minor, taxMode === 'exclusive' ? '352' : '326'); assert.equal(first.tax_minor, taxMode === 'exclusive' ? '26' : '24');
      assert.equal(first.basis_points, 150); assert.equal(first.fee_minor, '5');
      const payload = f.orders[0].payload.order;
      assert.equal(payload.discountCode.itemFixedDiscountCode.amountSet.shopMoney.amount, '3.02');
      assert.equal(payload.lineItems[0].priceSet.shopMoney.amount, '2.01'); assert.equal(payload.lineItems[0].quantity, 3);
      assert.equal(payload.shippingLines[0].priceSet.shopMoney.amount, '0.25');
      assert.equal(payload.transactions[0].amountSet.shopMoney.amount, taxMode === 'exclusive' ? '3.52' : '3.26');
      f.ledger.store.lifetime_minor = '24999990';
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id); assert.equal(result.state, 'active', JSON.stringify(result));
        const renewal = [...f.ledger.attempts.values()][1]; assert.equal(renewal.basis_points, 50); assert.equal(renewal.fee_minor, '2');
        assert.equal(f.orders.length, 2); assert.equal(f.provider.fixture.paymentCalls.length, 2);
        await f.controller.processSubscription(id); assert.equal(f.provider.fixture.paymentCalls.length, 2);
      });
      // The original billed snapshot survives later resource edits unchanged.
      const original = JSON.stringify(f.orders[0].payload); f.offer.version++;
      await withCycleClock(f, id, async () => { await f.controller.processSubscription(id); });
      assert.equal(f.provider.fixture.paymentCalls.length, 2); assert.equal(JSON.stringify(f.orders[0].payload), original);
    });
  }
});
test('discounted post-trial first real payment creates only a real discounted order after expiry', async () => {
  const f = fixture({ trialDays: 5, discountPercent: 12.5 }); await http(f, async request => {
    const { id } = await enroll(f, request); assert.equal(f.provider.fixture.paymentCalls.length, 0); assert.equal(f.orders.length, 0);
    await withCycleClock(f, id, async () => {
      const result = await f.controller.processSubscription(id); assert.equal(result.state, 'active', JSON.stringify(result));
      assert.equal(f.orders.length, 1); assert.equal(f.orders[0].payload.order.discountCode.itemFixedDiscountCode.amountSet.shopMoney.amount, '12.50');
      assert.equal(f.orders[0].payload.order.transactions[0].amountSet.shopMoney.amount, '94.50');
      assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal([...f.cycles.values()][0].state, 'trial');
    });
  });
});
test('discount renewal decline or unknown outcome never creates duplicate payment/order', async () => {
  for (const outcome of ['decline','unknown']) {
    const f = fixture({ discountPercent: 10 }); await http(f, async request => {
      const { id } = await started(f, request);
      if (outcome === 'unknown') f.provider.fixture.failOnce = true;
      else { const original = f.provider.createPayment.bind(f.provider); f.provider.createPayment = async (...args) => {
        const payment = await original(...args); payment.status = 'uncollectible'; payment.paid_at = null; return payment;
      }; }
      await withCycleClock(f, id, async () => {
        for (let i = 0; i < 15; i++) await f.controller.processSubscription(id);
        assert.equal(f.provider.fixture.paymentCalls.length, 2); assert.equal(f.orders.length, 1);
        assert.equal(f.subscriptions.get(id).state, outcome === 'decline' ? 'failed' : 'review');
      });
    });
  }
});
test('trial migration protects immutable no-money receipt and exact accepted expiry', async () => {
  const sql = await readFile(new URL('../migrations/021_subscription_offer_extensions.sql', import.meta.url), 'utf8');
  assert.match(sql, /trial_ends_at=accepted_at/); assert.match(sql, /trialChargeMinor/); assert.match(sql, /trialCreatesOrder/);
  assert.match(sql, /state<>'trial' OR \(cycle_number=0 AND checkout_id IS NULL/);
  assert.match(sql, /OLD.state IN \('trial','paid','failed','review'\)/); assert.match(sql, /VALUES\(21\)/);
  assert.doesNotMatch(sql, /GRANT |TRUNCATE |DELETE FROM|ALTER TABLE mulch_(fee|shopper)/i);
});

test('saved-card adapter rejects every zero-money trial payment before provider submission', () => {
  const adapter = new CustomerSubscriptionPaymentAdapter({ provider: null });
  const credential = {memberId:'mber_SyntheticBuyer',paymentMethodId:'payt_SyntheticCard',offSession:true};
  for (const priceMinor of ['0','00','-1','0.00',0,undefined]) assert.throws(() => adapter.validateIntent({credential,priceMinor}), e => e.code === 'customer_subscription_zero_charge_forbidden');
  assert.doesNotThrow(() => adapter.validateIntent({credential,priceMinor:'100'}));
});
test('trial expiry does not bypass current paid Premium authority or immutable saved-customer identity', async () => {
  for (const denied of ['access','method']) {
    const f = fixture({trialDays:1}); await http(f, async request => {
      const {id}=await enroll(f,request); if (denied==='access') f.setAccess(false); else f.setSetup('user_ForeignBuyer');
      await withCycleClock(f,id,async()=>{ await f.controller.processSubscription(id); });
      assert.equal(f.subscriptions.get(id).state,'review'); assert.equal(f.provider.fixture.paymentCalls.length,0); assert.equal(f.orders.length,0);
    });
  }
});

test('trusted initial subscription pricing creates an explicit offer-bound cart without payment or enrollment', async () => {
  const f = fixture({ discountPercent: 10 });
  const original = clone(f.initial), requestId = randomUUID();
  const created = await f.controller.createOfferCheckout(f.initial.id, f.offer.id, 'SYNTHETIC_BUYER_CAPABILITY', {requestId,confirmed:true});
  assert.notEqual(created.id, f.initial.id); assert.equal(created.chargePerformed, false);
  assert.equal(created.enrollmentPath, `/customer-subscriptions/checkouts/${created.id}/offers/${f.offer.id}`);
  assert.deepEqual(f.checkouts.get(f.initial.id), original); assert.equal(f.provider.fixture.chargeCount, 0);
  assert.equal(f.subscriptions.size, 0);
});
test('trusted initial offer pricing refuses missing explicit intent, revoked publication and submitted original payments', async () => {
  for (const change of ['consent','revoked','submitted']) {
    const f = fixture({discountPercent:10});
    if(change==='revoked')f.offer.status='draft';
    if(change==='submitted')f.checkouts.get(f.initial.id).command_hash='f'.repeat(64);
    await assert.rejects(f.controller.createOfferCheckout(f.initial.id,f.offer.id,'SYNTHETIC_BUYER_CAPABILITY',{requestId:randomUUID(),confirmed:change!=='consent'}));
    assert.equal(f.provider.fixture.chargeCount,0);
  }
});

function replacement(f, version) {
  const selected = { subject: 'user_SyntheticBuyer', memberId: 'mber_SyntheticBuyer', accountId: f.binding.accountId,
    setupIntentId: `sint_Replacement${version}`, paymentMethodId: `payt_Replacement${version}`, version,
    receiptId: randomUUID(), originalHash: 'a'.repeat(64), nativeVerified: true };
  f.setSetupMethod(selected.setupIntentId, selected.paymentMethodId); return selected;
}
test('parent selects replacement only for a new unsubmitted renewal, never original enrollment or cycle zero', async () => {
  const f = fixture(); let selected = replacement(f, 1), selections = 0;
  f.controller = createCustomerSubscriptions({ ...f.options, paymentMethods: { configured: true,
    async currentMethodForSubscription() { selections++; return selected; } } });
  await http(f, async request => {
    const { id } = await started(f, request), original = clone(f.subscriptions.get(id));
    assert.equal(selections, 0); assert.equal(f.provider.fixture.paymentCalls[0].body.payment_method_id, 'payt_SyntheticCard'); assert.equal('confirmation_token' in f.provider.fixture.paymentCalls[0].body, false);
    await withCycleClock(f, id, async () => {
      const result = await f.controller.processSubscription(id); assert.equal(result.currentCycle, 1, JSON.stringify(result));
    });
    assert.equal(selections, 1); assert.equal(f.provider.fixture.paymentCalls[1].body.payment_method_id, selected.paymentMethodId);
    const firstRenewal = [...f.cycles.values()].find(c => c.cycle_number === 1), frozen = clone(f.checkouts.get(firstRenewal.checkout_id));
    const command = vault.open(frozen.engine_input_ciphertext, `mulch-shopper-command:${frozen.id}`);
    assert.equal(command.subscriptionBuyer.methodVersion, 1); assert.equal(command.subscriptionBuyer.methodReceiptId, selected.receiptId);
    assert.equal(command.credential.offSession, true); selected = replacement(f, 2);
    await withCycleClock(f, id, async () => {
      const result = await f.controller.processSubscription(id); assert.equal(result.currentCycle, 2, JSON.stringify(result));
    });
    assert.equal(selections, 2); assert.equal(f.provider.fixture.paymentCalls[2].body.payment_method_id, selected.paymentMethodId);
    assert.deepEqual(f.checkouts.get(firstRenewal.checkout_id), frozen);
    for (const key of ['customer_subject','member_id','setup_intent_id','payment_method_id','terms','terms_hash','snapshot_ciphertext','accepted_at'])
      assert.deepEqual(f.subscriptions.get(id)[key], original[key]);
    assert.equal(f.orders.length, 3); assert.equal(f.ledger.captures, 3);
  });
});
test('parent submitted and unknown GET/event reconciliation uses the sealed original cycle method after a later replacement', async () => {
  for (const outcome of ['pending', 'unknown']) {
    const f = fixture(); let selected = replacement(f, 1), selections = 0, forbidSelection = false;
    f.controller = createCustomerSubscriptions({ ...f.options, paymentMethods: { configured: true,
      async currentMethodForSubscription() { assert.equal(forbidSelection, false, 'Submitted reconciliation must not read a new overlay'); selections++; return selected; } } });
    await http(f, async request => {
      const { id } = await started(f, request);
      f.provider.fixture.pending = outcome === 'pending'; f.provider.fixture.failOnce = outcome === 'unknown';
      await withCycleClock(f, id, async () => {
        await f.controller.processSubscription(id);
        assert.equal(selections, 1); assert.equal(f.provider.fixture.paymentCalls.length, 2);
        const savedCycle = [...f.cycles.values()].find(c => c.cycle_number === 1), checkoutRow = f.checkouts.get(savedCycle.checkout_id);
        const frozen = clone(checkoutRow), submittedBuyer = vault.open(frozen.engine_input_ciphertext, `mulch-shopper-command:${frozen.id}`).subscriptionBuyer;
        const payment = [...f.provider.fixture.payments.values()][1], attempt = [...f.ledger.attempts.values()][1];
        assert.equal(submittedBuyer.paymentMethodId, selected.paymentMethodId); assert.equal(submittedBuyer.methodVersion, 1);
        payment.member_id = null; // Fresh setup proof must use this sealed replacement, not a later selection.
        selected = replacement(f, 2); forbidSelection = true;
        const reads = f.provider.reads;
        await f.controller.processSubscription(id); // Existing pending payment GET, or read-only unknown-without-ID path.
        if (outcome === 'pending') assert.ok(f.provider.reads > reads);
        else { assert.equal(attempt.payment_id, undefined); assert.equal(f.provider.reads, reads); }
        assert.equal((await request(`/api/customer-subscriptions/${id}`)).status, 200);
        payment.status = 'paid'; payment.paid_at = new Date().toISOString();
        assert.equal(payment.payment_method_id, submittedBuyer.paymentMethodId);
        const event = { type: 'payment.succeeded', paymentId: payment.id, accountId: f.binding.accountId, attemptId: attempt.id, storeId: f.appRow.id };
        assert.equal((await f.controller.paymentEvent(event)).currentCycle, 1);
        await f.controller.paymentEvent(event); await f.controller.processSubscription(id);
        assert.equal(selections, 1); assert.equal(f.provider.fixture.paymentCalls.length, 2);
        assert.equal(f.ledger.captures, 2); assert.equal(f.orders.length, 2); assert.deepEqual(checkoutRow, frozen);
      });
    });
  }
});

test('scoped renewal retains subscription operation on actual shared engine assertions, reservation and historical capture proof', async () => {
  for (const allowed of [true, false]) {
    const f = fixture(); await http(f, async request => {
      const { id } = await started(f, request); const assertions = [], reservations = new Map(), historical = [];
      const authorization = { async schemaReady() { return true; }, async assertAllowed(input) {
        assertions.push(input); assert.equal(input.operation, 'subscription'); assert.equal(input.storeId, f.appRow.id);
        if (!allowed) throw new FeeError('payment_authorization_operation_not_approved', 'Synthetic scope denied', 409);
      }, async withPayment(input, work) {
        assert.equal(input.operation, 'subscription'); assert.equal(input.grossMinor, f.terms.grossMinor);
        assert.equal(input.reviewId, f.approved.id); assert.equal(input.accountId, f.binding.accountId);
        reservations.set(input.attemptId, input); return work();
      }, async assertReserved(input) {
        historical.push(input); assert.equal(input.operation, 'subscription'); assert.equal(input.mode, 'verification');
        assert.equal(input.grossMinor, reservations.get(input.attemptId)?.grossMinor);
        assert.equal(input.reviewId, f.approved.id);
      } };
      const scopedEnv = { ...env, MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: 'yes',
        TAX_INCLUSIVE_SANDBOX_VERIFIED: undefined, ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: undefined, BUYER_FEES_DISABLED_VERIFIED: undefined };
      f.provider.env = scopedEnv; f.ledger.paymentAuthorization = authorization;
      f.controller = createCustomerSubscriptions({ ...f.options, env: scopedEnv,
        models: { ...f.options.models, fees: { repository: f.ledger, paymentAuthorization: authorization } } });
      assert.equal(f.controller.configured, true); assert.equal(await f.controller.ready(), true);
      // Schedule manipulation here is an existing isolated fixture pattern only;
      // no live worker, real card, native date or production row is involved.
      f.subscriptions.get(id).next_renewal_at = new Date(Date.now() - 1000).toISOString();
      const result = await f.controller.processSubscription(id);
      if (allowed) {
        assert.equal(result.state, 'active'); assert.equal(f.provider.fixture.chargeCount, 2);
        assert.equal(reservations.size, 1); assert.equal(historical.length, 1); assert.equal(f.orders.length, 2);
        assert.ok(assertions.length >= 4); assert.ok(assertions.some(input => reservations.has(input.attemptId)));
        await f.controller.processSubscription(id); assert.equal(f.provider.fixture.chargeCount, 2); assert.equal(reservations.size, 1);
      } else {
        assert.equal(result.state, 'blocked'); assert.equal(f.provider.fixture.chargeCount, 1);
        assert.equal(reservations.size, 0); assert.equal(historical.length, 0); assert.equal(f.orders.length, 1);
      }
    });
  }
});

// This helper installs the exact same policy on the controller and shared ledger.
// All grants, provider captures and checkout seals are synthetic in-memory data.
function scopedInitial(f, overrides = {}) {
  const assertions = [], reservations = new Map(), historical = [], nativeReads = [];
  const authorization = {
    async schemaReady() { return true; },
    async assertAllowed(input) {
      assertions.push(clone(input));
      assert.equal(input.operation, 'subscription'); assert.equal(input.storeId, f.appRow.id);
      assert.equal(input.reviewId, f.approved.id); assert.equal(input.accountId, f.binding.accountId);
      assert.equal(input.shippingResourceId, f.approved.shipping_resource_id);
      assert.equal(input.shippingVersion, f.approved.shipping_version);
      if (input.grossMinor !== undefined) assert.equal(input.grossMinor, f.terms.grossMinor);
    },
    async withPayment(input, work) {
      assert.equal(input.operation, 'subscription'); assert.equal(input.grossMinor, f.terms.grossMinor);
      assert.ok(f.ledger.attempts.has(input.attemptId)); assert.equal(reservations.has(input.attemptId), false);
      reservations.set(input.attemptId, clone(input)); return work();
    },
    async assertReserved(input) {
      historical.push(clone(input)); const reserved = reservations.get(input.attemptId);
      assert.ok(reserved); assert.equal(input.operation, reserved.operation); assert.equal(input.operation, 'subscription');
      assert.equal(input.mode, 'verification'); assert.equal(input.grossMinor, reserved.grossMinor);
      assert.equal(input.reviewId, reserved.reviewId); assert.equal(input.accountId, reserved.accountId);
    },
    ...overrides,
  };
  const settings = { ...env, MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: 'yes', TAX_INCLUSIVE_SANDBOX_VERIFIED: undefined,
    ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: undefined, BUYER_FEES_DISABLED_VERIFIED: undefined };
  f.provider.env = settings; f.ledger.paymentAuthorization = authorization;
  for (const name of ['permissions', 'setupIntent', 'member']) {
    const original = f.options.subscriptionProvider[name].bind(f.options.subscriptionProvider);
    f.options.subscriptionProvider[name] = async (...args) => { nativeReads.push(name); return original(...args); };
  }
  f.options = { ...f.options, env: settings, models: { ...f.options.models,
    fees: { repository: f.ledger, paymentAuthorization: authorization } } };
  f.controller = createCustomerSubscriptions(f.options);
  return { authorization, assertions, reservations, historical, nativeReads };
}
function assertUnsubmitted(f, scope) {
  assert.equal(f.provider.fixture.chargeCount, 0); assert.equal(f.ledger.attempts.size, 0);
  assert.equal(f.orders.length, 0); assert.equal(scope.reservations.size, 0);
  for (const first of f.cycles.values()) assert.equal(first.submission_started_at, null);
  for (const row of f.checkouts.values()) { assert.equal(row.command_hash, null); assert.equal(row.engine_input_ciphertext, undefined); }
}

test('generic zero-discount scoped initial carts require offer conversion and reject terms/enrollment before native setup or payment', async () => {
  for (const operation of ['one_time', 'upsell', 'retention', undefined]) {
    const f = fixture({ paymentOperation: operation }), original = clone(f.initial), scope = scopedInitial(f);
    assert.equal(f.controller.configured, true); assert.equal(await f.controller.ready(), true);
    await http(f, async request => {
      const discovered = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers`);
      assert.equal(discovered.status, 200); assert.equal(discovered.data.offers.length, 1);
      assert.equal(discovered.data.offers[0].requiresOfferCheckout, true);
      assert.equal(discovered.data.offers[0].discountPercent, 0); assert.equal(discovered.data.offers[0].grossMinor, null);
      const terms = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}`);
      assert.equal(terms.status, 409); assert.equal(terms.data.error, 'customer_subscription_offer_checkout_required');
      const result = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: {
        requestId: randomUUID(), checkoutId: f.initial.id, offerId: f.offer.id, setupIntentId: 'sint_SyntheticSetup',
        termsHash: '1'.repeat(64), accepted: true, allowOffSession: true } });
      assert.equal(result.status, 409); assert.equal(result.data.error, 'customer_subscription_offer_checkout_required');
    });
    assert.equal(f.subscriptions.size, 0); assert.equal(f.cycles.size, 0);
    assert.deepEqual(scope.nativeReads, []); assert.deepEqual(scope.assertions, []);
    assert.deepEqual(f.checkouts.get(f.initial.id), original); assertUnsubmitted(f, scope);
  }
});

test('legacy unsubmitted enrollment cannot start under scoped verification before conversion and has no submission marker', async () => {
  const f = fixture(); await http(f, async request => {
    const { id } = await enroll(f, request), scope = scopedInitial(f);
    const result = await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } });
    assert.equal(result.status, 409); assert.equal(result.data.error, 'customer_subscription_offer_checkout_required');
    assert.equal(f.subscriptions.get(id).state, 'enrolled'); assert.deepEqual(scope.nativeReads, []);
    assertUnsubmitted(f, scope);
  });
});

test('trusted zero-discount offer conversion seals subscription operation and initial flow reserves/captures only that scope', async () => {
  const f = fixture({ paymentOperation: 'one_time' }), original = clone(f.initial), scope = scopedInitial(f), requestId = randomUUID();
  const created = await f.controller.createOfferCheckout(f.initial.id, f.offer.id, 'SYNTHETIC_BUYER_CAPABILITY', { requestId, confirmed: true });
  assert.notEqual(created.id, f.initial.id); assert.equal(created.chargePerformed, false);
  const converted = f.checkouts.get(created.id), snapshot = openOrderSnapshot(converted, env.PAYLOAD_ENCRYPTION_KEY);
  assert.equal(snapshot.config.paymentOperation, 'subscription'); assert.equal(snapshot.config.offerPricing.kind, 'subscription-rule');
  assert.equal(snapshot.config.offerPricing.basisPoints, 0); assertUnsubmitted(f, scope);
  const replay = await f.controller.createOfferCheckout(f.initial.id, f.offer.id, 'SYNTHETIC_BUYER_CAPABILITY', { requestId, confirmed: true });
  assert.equal(replay.id, created.id); assert.deepEqual(f.checkouts.get(f.initial.id), original);
  f.initial = clone(converted);
  await http(f, async request => {
    const discovered = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers`);
    assert.equal(discovered.data.offers.length, 1); assert.equal(discovered.data.offers[0].requiresOfferCheckout, undefined);
    const { id } = await started(f, request);
    assert.equal(f.provider.fixture.chargeCount, 1); assert.equal(scope.reservations.size, 1);
    assert.equal(scope.historical.length, 1); assert.equal(f.orders.length, 1);
    assert.ok(scope.assertions.length >= 5); assert.ok(scope.assertions.every(v => v.operation === 'subscription'));
    assert.equal((await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } })).data.state, 'active');
    assert.equal(f.provider.fixture.chargeCount, 1); assert.equal(scope.reservations.size, 1);
    await assert.rejects(f.controller.createOfferCheckout(original.id, f.offer.id, 'SYNTHETIC_BUYER_CAPABILITY',
      { requestId, confirmed: true }), { code: 'customer_subscription_identity_changed' });
  });
  assert.deepEqual(f.checkouts.get(original.id), original);
});

test('zero-discount offer conversion/publication fail closed without the trusted operation-aware creator or with its wrong scope', async () => {
  for (const mode of ['missing', 'wrong', 'original']) {
    const f = fixture({ paymentOperation: 'one_time' }), scope = scopedInitial(f);
    if (mode === 'missing') delete f.options.shopperCheckout.createWithOffer;
    else f.options.shopperCheckout.createWithOffer = async (storeId, input) => mode === 'original'
      ? { id: f.initial.id } : f.options.shopperCheckout.create(storeId, input);
    if (mode === 'missing') {
      assert.deepEqual((await f.controller.publishedOffers(f.initial.id, 'SYNTHETIC_BUYER_CAPABILITY')).offers, []);
      f.offer.status = 'draft';
      await assert.rejects(f.controller.publishOffer({ user: { id: f.appRow.owner_id } }, f.appRow, f.offer.id, 'publish',
        { version: 1, confirmed: true }), { code: 'customer_subscriptions_unavailable' });
      assert.equal(f.offer.status, 'draft'); f.offer.status = 'active';
    }
    await assert.rejects(f.controller.createOfferCheckout(f.initial.id, f.offer.id, 'SYNTHETIC_BUYER_CAPABILITY',
      { requestId: randomUUID(), confirmed: true }), { code: mode === 'missing' ? 'customer_subscriptions_unavailable'
        : mode === 'wrong' ? 'customer_subscription_offer_checkout_required' : 'customer_subscription_identity_changed' });
    assert.equal(f.subscriptions.size, 0); assertUnsubmitted(f, scope);
  }
});

test('a captured one-time original cannot be converted, enrolled or reused as a subscription initial', async () => {
  const f = fixture({ paymentOperation: 'one_time' });
  await f.options.shopperCheckout.pay(f.initial.id, 'SYNTHETIC_BUYER_CAPABILITY', { confirmationToken: 'ctok_SyntheticBuyer' });
  await f.options.shopperOrders.complete(f.initial.id);
  const original = clone(f.checkouts.get(f.initial.id)), scope = scopedInitial(f);
  await assert.rejects(f.controller.createOfferCheckout(f.initial.id, f.offer.id, 'SYNTHETIC_BUYER_CAPABILITY',
    { requestId: randomUUID(), confirmed: true }), { code: 'customer_subscription_identity_changed' });
  await http(f, async request => {
    assert.equal((await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}`)).status, 409);
    const result = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: {
      requestId: randomUUID(), checkoutId: f.initial.id, offerId: f.offer.id, setupIntentId: 'sint_SyntheticSetup',
      termsHash: '1'.repeat(64), accepted: true, allowOffSession: true } });
    assert.equal(result.status, 409);
  });
  assert.equal(f.provider.fixture.chargeCount, 1); assert.equal(f.ledger.captures, 1); assert.equal(f.orders.length, 1);
  assert.equal(f.subscriptions.size, 0); assert.equal(f.checkouts.size, 1); assert.equal(scope.reservations.size, 0);
  assert.deepEqual(f.checkouts.get(f.initial.id), original); assert.deepEqual(scope.nativeReads, []);
});

test('missing, incomplete, different and throwing installed scoped policies cannot enroll or start even a sealed subscription cart', async () => {
  for (const mode of ['missing', 'incomplete', 'different', 'schema', 'allowed', 'second-start-guard']) {
    const f = fixture({ paymentOperation: 'subscription' }); await http(f, async request => {
      const enrollment = await enroll(f, request), scope = scopedInitial(f);
      if (mode === 'missing') { delete f.ledger.paymentAuthorization; delete f.options.models.fees.paymentAuthorization; }
      if (mode === 'incomplete') delete scope.authorization.withPayment;
      if (mode === 'different') f.options.models.fees.paymentAuthorization = { ...scope.authorization };
      if (mode === 'schema') scope.authorization.schemaReady = async () => { throw Error('Synthetic unavailable schema'); };
      if (mode === 'allowed') scope.authorization.assertAllowed = async () => { throw new FeeError('payment_authorization_operation_not_approved', 'Synthetic denial', 409); };
      f.controller = createCustomerSubscriptions(f.options);
      if (mode !== 'second-start-guard') {
        const terms = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}`);
        assert.ok([409, 503].includes(terms.status));
        const result = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: { ...enrollment.body, requestId: randomUUID() } });
        assert.ok([409, 503].includes(result.status)); assert.equal(f.subscriptions.size, 1);
      } else {
        let calls = 0;
        scope.authorization.assertAllowed = async () => { if (++calls === 2) throw new FeeError('payment_authorization_operation_not_approved', 'Synthetic changed policy', 409); };
      }
      const result = await request(`/api/customer-subscriptions/${enrollment.id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(enrollment.id).terms_hash } });
      assert.ok([409, 503].includes(result.status)); assert.equal(f.subscriptions.get(enrollment.id).state, 'enrolled');
      if (mode !== 'second-start-guard') assert.deepEqual(scope.nativeReads, []);
      assertUnsubmitted(f, scope);
    });
  }
});

test('already-submitted scoped initial capture and enrollment replay never consult current approval or allocate another reservation', async () => {
  const f = fixture({ paymentOperation: 'subscription' }), scope = scopedInitial(f); f.provider.fixture.pending = true;
  await http(f, async request => {
    const enrollment = await enroll(f, request);
    assert.equal((await request(`/api/customer-subscriptions/${enrollment.id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(enrollment.id).terms_hash } })).status, 200);
    assert.equal(scope.reservations.size, 1); const original = clone(f.checkouts.get(f.initial.id));
    scope.authorization.assertAllowed = async () => assert.fail('Historical reconciliation must not consult current approval');
    scope.authorization.withPayment = async () => assert.fail('Historical capture must not reserve or submit again');
    const clock = Date.now; Date.now = () => Date.parse(original.expires_at) + 1000;
    try {
      const replay = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: enrollment.body });
      assert.equal(replay.status, 201); assert.equal(replay.data.id, enrollment.id);
      const payment = [...f.provider.fixture.payments.values()][0]; payment.status = 'paid'; payment.paid_at = new Date().toISOString();
      const result = await request(`/api/customer-subscriptions/${enrollment.id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(enrollment.id).terms_hash } });
      assert.equal(result.status, 200, JSON.stringify(result)); assert.equal(result.data.state, 'active'); assert.equal(f.orders.length, 1);
      assert.equal(f.provider.fixture.chargeCount, 1); assert.equal(scope.reservations.size, 1); assert.equal(f.ledger.captures, 1);
      assert.deepEqual(f.checkouts.get(f.initial.id), original);
    } finally { Date.now = clock; }
  });
});

test('fully native-approved unsealed zero-discount legacy initial and paid replay retain policy-optional behavior', async () => {
  const f = fixture(); delete f.options.shopperCheckout.createWithOffer;
  assert.equal(openOrderSnapshot(f.initial, env.PAYLOAD_ENCRYPTION_KEY).config.paymentOperation, undefined);
  await http(f, async request => {
    const { id } = await started(f, request), original = clone(f.checkouts.get(f.initial.id));
    assert.equal(f.provider.fixture.chargeCount, 1); assert.equal(f.orders.length, 1);
    assert.equal((await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } })).data.state, 'active');
    assert.equal(f.provider.fixture.chargeCount, 1); assert.deepEqual(f.checkouts.get(f.initial.id), original);
  });
});

// A setup-mode save can supply the authorized member/method before the member
// becomes a joined, retrievable purchaser. These are synthetic-only fixtures.
test('pre-purchase succeeded setup enrolls once without requiring a joined member, including trials', async () => {
  for (const trialDays of [0, 1]) {
    const f = fixture({ trialDays }); let memberReads = 0;
    f.options.subscriptionProvider.member = async () => { memberReads++; throw new FeeError('not_found', 'Synthetic pre-purchase member is not materialized.', 404); };
    await http(f, async request => {
      const e = await enroll(f, request);
      assert.equal(f.subscriptions.size, 1); assert.equal(f.cycles.size, 1);
      assert.equal(f.provider.fixture.paymentCalls.length, 0); assert.equal(f.ledger.attempts.size, 0); assert.equal(memberReads, 0);
      f.checkouts.get(f.initial.id).expires_at = new Date(0).toISOString();
      const replay = await request('/api/customer-subscriptions/enrollments', { method: 'POST', body: e.body });
      assert.equal(replay.status, 201); assert.equal(replay.data.id, e.id); assert.equal(f.subscriptions.size, 1); assert.equal(memberReads, 0);
    });
  }
});
test('buyer-confirmed first payment uses exact saved setup before membership exists and never reposts', async () => {
  const f = fixture(); let memberReads = 0;
  f.options.subscriptionProvider.member = async () => { memberReads++; throw new FeeError('not_found', 'Synthetic pre-purchase member is not materialized.', 404); };
  await http(f, async request => {
    const { id } = await started(f, request);
    assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal(f.orders.length, 1); assert.equal(memberReads, 0);
    const replay = await request(`/api/customer-subscriptions/${id}/start`, { method: 'POST', body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash } });
    assert.equal(replay.status, 200); assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal(memberReads, 0);
  });
});
test('first real post-trial charge carries setup-only proof through quote and pre-submit guards', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture({ trialDays: 1 }); let memberReads = 0;
    f.options.subscriptionProvider.member = async () => { memberReads++; throw new FeeError('not_found', 'Synthetic pre-purchase member is not materialized.', 404); };
    await http(f, async request => {
      const { id } = await enroll(f, request); assert.equal(f.provider.fixture.paymentCalls.length, 0);
      if (uncertain) f.provider.fixture.failOnce = true;
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id);
        if (!uncertain) { assert.equal(result.state, 'active', JSON.stringify(result)); assert.equal(f.orders.length, 1); }
        for (let i = 0; i < 3; i++) await f.controller.processSubscription(id);
        assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal(memberReads, 0);
        assert.equal([...f.cycles.values()][0].state, 'trial');
      });
    });
  }
});
test('after a paid cycle every later renewal still requires the exact joined member', async () => {
  for (const problem of ['missing', 'account', 'subject', 'id', 'left']) {
    const f = fixture(); await http(f, async request => {
      const { id } = await started(f, request); let memberReads = 0;
      f.options.subscriptionProvider.member = async memberId => {
        memberReads++;
        if (problem === 'missing') throw new FeeError('not_found', 'Synthetic unavailable purchaser.', 404);
        return { id: problem === 'id' ? 'mber_Foreign' : memberId,
          account_id: problem === 'account' ? 'biz_Foreign' : f.binding.accountId,
          user: { id: problem === 'subject' ? 'user_Foreign' : 'user_SyntheticBuyer' }, status: problem === 'left' ? 'left' : 'joined' };
      };
      await withCycleClock(f, id, async () => { await f.controller.processSubscription(id); });
      assert.ok(memberReads > 0); assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.equal(f.orders.length, 1);
    });
  }
});

// A receipt lookup never creates an enrollment, native method, quote or charge.
test('read-only enrollment lookup recovers the exact committed receipt after cart expiry without any write or native method read', async () => {
  const f=fixture();await http(f,async request=>{
    const e=await enroll(f,request);const path=`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}/enrollments/${e.body.requestId}`;
    f.checkouts.get(f.initial.id).expires_at=new Date(0).toISOString();
    const query=f.pool.query.bind(f.pool);f.pool.query=async(sql,params)=>{assert.doesNotMatch(sql,/\b(?:INSERT|UPDATE|DELETE|BEGIN)\b/);return query(sql,params);};
    for(const name of ['setupIntent','member','permissions'])f.options.subscriptionProvider[name]=async()=>assert.fail('Receipt lookup must not provision or verify a new payment method');
    f.options.authority.withStore=async()=>assert.fail('Receipt lookup must not renew store authority or start payment work');
    const result=await request(path);assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.data.enrollment.id,e.id);assert.equal(result.data.enrollment.state,'enrolled');
    assert.equal(result.data.enrollment.nativeVerified,false);assert.ok(!('payment_method_id'in result.data.enrollment));assert.ok(!('customer_subject'in result.data.enrollment));
    assert.equal(f.subscriptions.size,1);assert.equal(f.cycles.size,1);assert.equal(f.ledger.attempts.size,0);assert.equal(f.provider.fixture.paymentCalls.length,0);
  });
});
test('enrollment receipt lookup cannot discover another customer, checkout, offer, account or invalid capability and cannot accept POST',async()=>{
  const f=fixture();await http(f,async request=>{
    const e=await enroll(f,request),path=(checkout=f.initial.id,offer=f.offer.id,key=e.body.requestId)=>`/api/customer-subscriptions/checkouts/${checkout}/offers/${offer}/enrollments/${key}`;
    assert.deepEqual((await request(path(undefined,undefined,randomUUID()))).data,{enrollment:null});
    f.setCustomer('user_Foreign');assert.deepEqual((await request(path())).data,{enrollment:null});f.setCustomer('user_SyntheticBuyer');
    assert.equal((await request(path(undefined,randomUUID()))).status,404);
    const row=f.subscriptions.get(e.id);row.initial_checkout_id=randomUUID();assert.equal((await request(path())).status,404);row.initial_checkout_id=f.initial.id;
    row.account_id='biz_Foreign';assert.equal((await request(path())).status,404);row.account_id=f.binding.accountId;
    assert.equal((await request(path(),{headers:{'x-mulch-checkout-token':'WRONG_SYNTHETIC_CAPABILITY'}})).status,404);
    assert.equal((await request(path(),{method:'POST',body:{confirmed:true}})).status,404);
    assert.equal((await request(path()+'?token=untrusted')).status,400);
    assert.equal(f.subscriptions.size,1);assert.equal(f.ledger.attempts.size,0);assert.equal(f.provider.fixture.paymentCalls.length,0);
  });
});


test('initial purchase accepts only explicit true confirmation and the immutable accepted terms hash, never browser credentials', async () => {
  const f = fixture(); await http(f, async request => {
    const e = await enroll(f, request), path = `/api/customer-subscriptions/${e.id}/start`, termsHash = e.body.termsHash;
    for (const body of [{}, { confirmed: true }, { termsHash }, { confirmed: false, termsHash },
      { confirmed: 'true', termsHash }, { confirmed: true, termsHash: '0'.repeat(64) },
      { confirmed: true, termsHash, confirmationToken: 'ctok_NewCard' },
      { confirmed: true, termsHash, memberId: 'mber_Forged', paymentMethodId: 'payt_Forged' },
      { confirmed: true, termsHash, subject: 'user_Forged' }]) {
      const result = await request(path, { method: 'POST', body }); assert.ok([400,409].includes(result.status), JSON.stringify(result));
    }
    assert.equal(f.provider.fixture.paymentCalls.length, 0); assert.equal(f.ledger.attempts.size, 0);
    assert.equal([...f.cycles.values()][0].submission_started_at, null); assert.equal(f.checkouts.get(f.initial.id).command_hash, null);
    assert.equal((await request(path, { method: 'POST', body: { confirmed: true, termsHash }, headers: { Origin: 'https://foreign.example.test' } })).status, 403);
  });
});

test('unsubmitted initial start rejects wrong cycle, canceled/trial state and swapped immutable checkout/store identities before the marker', async () => {
  for (const scenario of ['current-cycle','cycle-number','cycle-subscription','cycle-checkout','canceled','paused','trial','store','owner','account','shop','product']) {
    const f = fixture({ trialDays: scenario === 'trial' ? 1 : 0 }); await http(f, async request => {
      const e = await enroll(f, request), row = f.subscriptions.get(e.id), first = [...f.cycles.values()][0];
      if (scenario === 'current-cycle') row.current_cycle = 1;
      else if (scenario === 'cycle-number') first.cycle_number = 1;
      else if (scenario === 'cycle-subscription') first.subscription_id = randomUUID();
      else if (scenario === 'cycle-checkout') first.checkout_id = randomUUID();
      else if (scenario === 'canceled') row.canceled_at = new Date().toISOString();
      else if (scenario === 'paused') row.state = 'paused';
      else if (scenario !== 'trial') { const checkout = f.checkouts.get(f.initial.id);
        const keys = { store:'store_id',owner:'owner_id',account:'account_id',shop:'shop_id',product:'product_id' };
        checkout[keys[scenario]] = scenario === 'account' ? 'biz_Foreign' : scenario === 'product' ? 'prod_Foreign' : randomUUID(); }
      const result = await request(`/api/customer-subscriptions/${e.id}/start`, { method:'POST', body:{ confirmed:true,termsHash:e.body.termsHash } });
      assert.ok([404,409].includes(result.status), `${scenario}: ${JSON.stringify(result)}`);
      assert.equal(first.submission_started_at, null); assert.equal(f.ledger.attempts.size, 0); assert.equal(f.provider.fixture.paymentCalls.length, 0);
    });
  }
});

test('initial saved setup rejects changed subject/account/member/method/status/type and never reads a joined member or replacement overlay', async () => {
  for (const scenario of ['id','subject','account','member','method','status','type']) {
    const f = fixture(); await http(f, async request => {
      const e = await enroll(f, request), native = f.options.subscriptionProvider, original = native.setupIntent.bind(native);
      native.member = async () => assert.fail('Initial purchase must not require a joined member');
      native.setupIntent = async (...args) => { const setup = await original(...args);
        if (scenario === 'subject') setup.user.id = 'user_Foreign';
        else setup[{id:'id',account:'account_id',member:'member_id',method:'payment_method_id',status:'status',type:'payment_method_type'}[scenario]] =
          {id:'sint_Foreign',account:'biz_Foreign',member:'mber_Foreign',method:'payt_Foreign',status:'processing',type:'bank'}[scenario];
        return setup; };
      f.controller = createCustomerSubscriptions({ ...f.options, paymentMethods:{ configured:true,
        currentMethodForSubscription:async()=>assert.fail('Initial purchase cannot select a renewal replacement') } });
      const result = await request(`/api/customer-subscriptions/${e.id}/start`, { method:'POST', body:{confirmed:true,termsHash:e.body.termsHash} });
      assert.equal(result.status,409,JSON.stringify(result)); assert.equal([...f.cycles.values()][0].submission_started_at,null);
      assert.equal(f.provider.fixture.paymentCalls.length,0); assert.equal(f.ledger.attempts.size,0);
    });
  }
});

test('changed exact price/gross/tax/shipping snapshots cannot start an enrolled initial purchase', async () => {
  for (const key of ['priceMinor','grossMinor','taxMinor','shippingMinor']) {
    const f=fixture({shippingRate:'25'}); await http(f,async request=>{
      const e=await enroll(f,request), row=f.checkouts.get(f.initial.id), snapshot=openOrderSnapshot(row,env.PAYLOAD_ENCRYPTION_KEY);
      if (key==='shippingMinor') {
        snapshot.config.shipping.config.zones[0].rateMinor='26';
        row.config_hash=snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'config',snapshot.config);
        for(const [field,column] of [['priceMinor','price_minor'],['grossMinor','gross_minor']]) {
          snapshot.cart[field]=(BigInt(snapshot.cart[field])+1n).toString();row[column]=snapshot.cart[field];
        }
      }
      else { snapshot.cart[key]=(BigInt(snapshot.cart[key])+1n).toString(); row[{priceMinor:'price_minor',grossMinor:'gross_minor',taxMinor:'tax_minor'}[key]]=snapshot.cart[key]; }
      row.snapshot_ciphertext=vault.seal(snapshot,`mulch-shopper-snapshot:${row.id}`);
      const result=await request(`/api/customer-subscriptions/${e.id}/start`,{method:'POST',body:{confirmed:true,termsHash:e.body.termsHash}});
      assert.equal(result.status,409,JSON.stringify(result));assert.equal([...f.cycles.values()][0].submission_started_at,null);
      assert.equal(f.provider.fixture.paymentCalls.length,0);assert.equal(f.ledger.attempts.size,0);
    });
  }
});

test('sealed initial CTok and any unknown/previous attempt are never rewritten, released or reposted',async()=>{
  for(const scenario of ['sealed-ctok','unknown-unsubmitted','unknown-submitted','marker-only']){
    const f=fixture();await http(f,async request=>{
      const e=await enroll(f,request), row=f.checkouts.get(f.initial.id),first=[...f.cycles.values()][0];
      if(scenario!=='marker-only'){
        const command={credential:'ctok_AlreadySealed'};row.command_hash=snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'engine-command',command);
        row.engine_input_ciphertext=vault.seal(command,`mulch-shopper-command:${row.id}`);
      }
      if(scenario.startsWith('unknown')){
        const result=await f.ledger.start(row.store_id,`mulch-checkout-${row.id}`,row.command_hash,`mulch-checkout:${row.id}`),a=f.ledger.attempts.get(result.attempt.id);
        a.status='unknown';if(scenario==='unknown-submitted')a.first_submit_at=new Date().toISOString();
      }
      if(scenario==='marker-only'){first.submission_started_at=new Date().toISOString();first.state='unknown';}
      const frozen=clone(row),slot=f.ledger.store.pending_attempt_id;
      for(let i=0;i<2;i++){
        const result=await request(`/api/customer-subscriptions/${e.id}/start`,{method:'POST',body:{confirmed:true,termsHash:e.body.termsHash}});
        assert.equal(result.status,['sealed-ctok','unknown-unsubmitted'].includes(scenario)?409:200,JSON.stringify(result));
      }
      assert.deepEqual(row,frozen);assert.equal(f.ledger.store.pending_attempt_id,slot);assert.equal(f.provider.fixture.paymentCalls.length,0);
    });
  }
});

test('post-quote loss of setup scopes or genuine customer identity fences initial command and never retries it',async()=>{
  for(const scenario of ['scope','subject','method','expired']){
    const f=fixture();await http(f,async request=>{
      const e=await enroll(f,request),quote=f.provider.quote.bind(f.provider);
      f.provider.quote=async(...args)=>{const result=await quote(...args);
        if(args[0].variant.application_fee_amount!==undefined){
          if(scenario==='scope')f.setScopes(false);
          if(scenario==='subject')f.setCustomer('user_Foreign');
          if(scenario==='method')f.setSetupMethod('sint_SyntheticSetup','payt_Foreign');
          if(scenario==='expired')f.options.customers.authenticateForCheckout=async()=>({provider:'whop',subject:'user_SyntheticBuyer',accountId:f.binding.accountId,expiresAt:new Date(0).toISOString()});
        }return result;};
      await request(`/api/customer-subscriptions/${e.id}/start`,{method:'POST',body:{confirmed:true,termsHash:e.body.termsHash}});
      const first=[...f.cycles.values()][0],frozen=clone(f.checkouts.get(f.initial.id));assert.ok(first.submission_started_at);
      f.setScopes(true);f.setCustomer('user_SyntheticBuyer');f.setSetupMethod('sint_SyntheticSetup','payt_SyntheticCard');
      await request(`/api/customer-subscriptions/${e.id}/start`,{method:'POST',body:{confirmed:true,termsHash:e.body.termsHash}});
      assert.deepEqual(f.checkouts.get(f.initial.id),frozen);assert.equal(f.provider.fixture.paymentCalls.length,0);
    });
  }
});

test('GET reconciles only an already-submitted current initial SCA payment and never starts a due enrollment, trial or renewal',async()=>{
  for(const scenario of ['enrolled','trial','pending']){
    const f=fixture({trialDays:scenario==='trial'?1:0});f.provider.fixture.pending=true;
    await http(f,async request=>{
      const e=await enroll(f,request);
      if(scenario==='pending'){
        assert.equal((await request(`/api/customer-subscriptions/${e.id}/start`,{method:'POST',body:{confirmed:true,termsHash:e.body.termsHash}})).status,200);
        const payment=[...f.provider.fixture.payments.values()][0];payment.status='paid';payment.paid_at=new Date().toISOString();
      }
      for(const name of ['create','createWithOffer','createForSubscription','pay','payWithSavedMethod'])f.options.shopperCheckout[name]=async()=>assert.fail('GET cannot start collection');
      for(const name of ['setupIntent','permissions','member'])f.options.subscriptionProvider[name]=async()=>assert.fail('Submitted GET must use original payment reads only');
      f.subscriptions.get(e.id).next_renewal_at=new Date(Date.now()-1000).toISOString();
      const result=await request(`/api/customer-subscriptions/${e.id}`);assert.equal(result.status,200,JSON.stringify(result));
      assert.equal(result.data.state,scenario==='pending'?'active':scenario==='trial'?'trialing':'enrolled');
      f.subscriptions.get(e.id).next_renewal_at=new Date(Date.now()-1000).toISOString();
      assert.equal((await request(`/api/customer-subscriptions/${e.id}`)).status,200);
      assert.equal(f.provider.fixture.paymentCalls.length,scenario==='pending'?1:0);assert.equal(f.orders.length,scenario==='pending'?1:0);assert.equal(f.cycles.size,1);
    });
  }
});

test('submitted savedBuyer proof pins exact original subject/account/member/method/version and buyer-present credential during GET',async()=>{
  for(const key of ['subject','accountId','memberId','paymentMethodId','methodVersion','offSession']){
    const f=fixture();f.provider.fixture.pending=true;await http(f,async request=>{
      const e=await enroll(f,request);await request(`/api/customer-subscriptions/${e.id}/start`,{method:'POST',body:{confirmed:true,termsHash:e.body.termsHash}});
      const row=f.checkouts.get(f.initial.id),command=vault.open(row.engine_input_ciphertext,`mulch-shopper-command:${row.id}`);
      if(key==='offSession')command.credential.offSession=true;
      else command.savedBuyer[key]=key==='methodVersion'?1:`${{subject:'user',accountId:'biz',memberId:'mber',paymentMethodId:'payt'}[key]}_Foreign`;
      row.command_hash=snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'engine-command',command);row.engine_input_ciphertext=vault.seal(command,`mulch-shopper-command:${row.id}`);
      [...f.ledger.attempts.values()][0].request_hash=row.command_hash;
      const result=await request(`/api/customer-subscriptions/${e.id}`);assert.equal(result.status,409,JSON.stringify(result));
      assert.equal(f.provider.fixture.paymentCalls.length,1);assert.equal(f.ledger.captures,0);assert.equal(f.orders.length,0);
    });
  }
});


test('exact enrollment receipt GET retains peer rate limiting without enrollment, method or payment writes',async()=>{
  const f=fixture();await http(f,async request=>{
    const e=await enroll(f,request),query=f.pool.query.bind(f.pool);
    let limits=0;f.options.shopperCheckout.rateLimit=async(key,max,seconds)=>{assert.match(key,/^peer:.*:customer-subscriptions$/);assert.equal(max,120);assert.equal(seconds,60);limits++;};
    for(const name of ['create','createWithOffer','pay','payWithSavedMethod'])f.options.shopperCheckout[name]=async()=>assert.fail('Receipt lookup must not enter payment controllers');
    for(const name of ['permissions','setupIntent','member'])f.options.subscriptionProvider[name]=async()=>assert.fail('Receipt lookup must not read native payment methods');
    f.pool.query=async(sql,values)=>{assert.doesNotMatch(sql,/\b(?:INSERT|UPDATE|DELETE|BEGIN)\b/);return query(sql,values);};
    const result=await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer.id}/enrollments/${e.body.requestId}`);
    assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.data.enrollment.id,e.id);
    assert.equal(limits,1);assert.equal(f.provider.fixture.paymentCalls.length,0);assert.equal(f.ledger.attempts.size,0);
  });
});

// Native fixtures only: the original saved setup, sealed credential and payment
// share one exact subject/member/card. No real receipt is transplanted here.
test('missing native member reconciles paid, original SCA and unknown payments only through fresh exact saved setup', async () => {
  for (const outcome of ['paid', 'sca', 'unknown']) for (const missing of [null, undefined]) {
    const f = fixture(); let setupProofs = 0, checkingPayment = false;
    const native = f.options.subscriptionProvider, setup = native.setupIntent.bind(native), paymentRead = f.provider.payment.bind(f.provider);
    native.member = async () => assert.fail('Initial missing-member proof must not require joined membership');
    native.setupIntent = async (id, deadline) => {
      if (checkingPayment) {
        setupProofs++; assert.equal(id, 'sint_SyntheticSetup');
        assert.ok(Number.isFinite(deadline) && deadline > Date.now() && deadline <= Date.now() + 15000);
      }
      return setup(id, deadline);
    };
    f.provider.payment = async id => {
      const p = await paymentRead(id); p.member_id = missing; checkingPayment = true;
      if (outcome === 'sca' && !p.paid_at) { p.status = 'requires_action'; p.client_secret = 'SYNTHETIC_ORIGINAL_SCA'; }
      return p;
    };
    f.provider.fixture.pending = outcome === 'sca'; f.provider.fixture.failOnce = outcome === 'unknown';
    await http(f, async request => {
      const e = await enroll(f, request), path = `/api/customer-subscriptions/${e.id}`;
      const body = { confirmed: true, termsHash: e.body.termsHash };
      const started = await request(path + '/start', { method: 'POST', body });
      assert.equal(started.status, 200, JSON.stringify(started));
      const row = f.checkouts.get(f.initial.id), original = clone(row), command = vault.open(row.engine_input_ciphertext, `mulch-shopper-command:${row.id}`);
      assert.equal(command.savedBuyer.methodVersion, 0); assert.equal(command.credential.offSession, false);
      assert.equal(command.credential.memberId, f.subscriptions.get(e.id).member_id);
      assert.equal(command.credential.paymentMethodId, command.savedBuyer.paymentMethodId);
      const a = [...f.ledger.attempts.values()][0], p = [...f.provider.fixture.payments.values()][0];
      const event = { type: 'payment.succeeded', paymentId: p.id, accountId: f.binding.accountId, attemptId: a.id };
      if (outcome === 'paid') assert.equal(started.data.state, 'active');
      else {
        assert.equal(started.data.state, 'enrolled'); assert.equal(f.orders.length, 0);
        assert.equal(f.ledger.captures, 0);
        if (outcome === 'unknown') {
          assert.equal(a.payment_id, undefined); const reads = f.provider.reads, slot = f.ledger.store.pending_attempt_id;
          assert.equal((await request(path)).status, 200);
          assert.equal((await request(path + '/start', { method: 'POST', body })).status, 200);
          assert.equal(f.provider.reads, reads); assert.equal(f.ledger.store.pending_attempt_id, slot);
        } else {
          assert.equal((await request(path)).data.state, 'enrolled');
          assert.equal((await f.controller.paymentEvent(event)).state, 'enrolled');
          assert.equal(p.id, a.payment_id); assert.equal(p.client_secret, 'SYNTHETIC_ORIGINAL_SCA');
          assert.equal(f.ledger.captures, 0);
        }
        p.status = 'paid'; p.paid_at = new Date().toISOString();
        const recovered = outcome === 'unknown' ? await f.controller.paymentEvent(event) : (await request(path)).data;
        assert.equal(recovered.state, 'active', JSON.stringify(recovered));
      }
      assert.ok(setupProofs > 0, 'A missing payment member always requires fresh native setup proof');
      assert.equal(f.orders.length, 1); assert.equal(f.ledger.captures, 1); assert.equal(f.provider.fixture.paymentCalls.length, 1);
      f.subscriptions.get(e.id).next_renewal_at = new Date(Date.now() - 1000).toISOString();
      assert.equal((await request(path)).status, 200); assert.equal(f.cycles.size, 1);
      assert.equal(f.provider.fixture.paymentCalls.length, 1); assert.deepEqual(row, original);
    });
  }
});

test('missing-member GET and unknown event reject wrong identities, setup, scope and unsealed or legacy commands without reposting', async () => {
  const scenarios = ['wrong-member', 'missing-method', 'wrong-method', 'missing-subject', 'wrong-subject',
    'setup-id', 'setup-account', 'setup-subject', 'setup-member', 'setup-method', 'setup-status', 'setup-type', 'scopes',
    'unsealed', 'legacy-ctok', 'legacy-object', 'mac', 'off-session', 'version', 'duplicate-buyer', 'payment-account'];
  for (const path of ['GET', 'event']) for (const scenario of scenarios) {
    const f = fixture(); f.provider.fixture.pending = path === 'GET'; f.provider.fixture.failOnce = path === 'event';
    await http(f, async request => {
      const e = await enroll(f, request);
      assert.equal((await request(`/api/customer-subscriptions/${e.id}/start`, { method: 'POST',
        body: { confirmed: true, termsHash: e.body.termsHash } })).status, 200);
      const row = f.checkouts.get(f.initial.id), a = [...f.ledger.attempts.values()][0], p = [...f.provider.fixture.payments.values()][0];
      p.member_id = null; p.status = 'paid'; p.paid_at = new Date().toISOString();
      if (scenario === 'wrong-member') p.member_id = 'mber_Foreign';
      if (scenario === 'missing-method') p.payment_method_id = null;
      if (scenario === 'wrong-method') p.payment_method_id = 'payt_Foreign';
      if (scenario === 'missing-subject') p.user = null;
      if (scenario === 'wrong-subject') p.user.id = 'user_Foreign';
      if (scenario === 'payment-account') p.account_id = 'biz_Foreign';
      if (scenario === 'scopes') f.setScopes(false);
      const native = f.options.subscriptionProvider, setup = native.setupIntent.bind(native);
      native.member = async () => assert.fail('Missing-member verification is not a joined Member fallback');
      native.setupIntent = async (...args) => {
        const proof = await setup(...args);
        if (scenario === 'setup-subject') proof.user.id = 'user_Foreign';
        else if (scenario.startsWith('setup-')) {
          const key = scenario.slice(6), fields = { id: 'id', account: 'account_id', member: 'member_id', method: 'payment_method_id', status: 'status', type: 'payment_method_type' };
          proof[fields[key]] = { id: 'sint_Foreign', account: 'biz_Foreign', member: 'mber_Foreign', method: 'payt_Foreign', status: 'processing', type: 'bank' }[key];
        }
        return proof;
      };
      if (scenario === 'unsealed') delete row.engine_input_ciphertext;
      if (['legacy-ctok', 'legacy-object', 'off-session', 'version', 'duplicate-buyer'].includes(scenario)) {
        const command = vault.open(row.engine_input_ciphertext, `mulch-shopper-command:${row.id}`);
        if (scenario.startsWith('legacy-')) { delete command.savedBuyer; if (scenario === 'legacy-ctok') command.credential = 'ctok_Legacy'; }
        if (scenario === 'off-session') command.credential.offSession = true;
        if (scenario === 'version') command.savedBuyer.methodVersion = 1;
        if (scenario === 'duplicate-buyer') command.subscriptionBuyer = clone(command.savedBuyer);
        row.command_hash = snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'engine-command', command);
        row.engine_input_ciphertext = vault.seal(command, `mulch-shopper-command:${row.id}`); a.request_hash = row.command_hash;
      }
      if (scenario === 'mac') { row.command_hash = '0'.repeat(64); a.request_hash = row.command_hash; }
      const original = clone(row), slot = f.ledger.store.pending_attempt_id;
      if (path === 'GET') {
        const result = await request(`/api/customer-subscriptions/${e.id}`);
        assert.equal(result.status, scenario === 'scopes' ? 503 : 409, `${scenario}: ${JSON.stringify(result)}`);
      } else {
        await assert.rejects(f.controller.paymentEvent({ type: 'payment.succeeded', paymentId: p.id,
          accountId: f.binding.accountId, attemptId: a.id }),
        error => error.code === (scenario === 'scopes' ? 'customer_subscription_scopes_required' : 'customer_subscription_identity_changed'), scenario);
        assert.equal(a.payment_id, undefined, 'Unproven unknown events cannot bind a payment ID');
      }
      assert.equal(f.ledger.captures, 0); assert.equal(f.orders.length, 0); assert.equal(f.provider.fixture.paymentCalls.length, 1);
      assert.equal(f.ledger.store.pending_attempt_id, slot); assert.deepEqual(row, original);
    });
  }
});

// Durable retention rows below are in-memory fixtures, never native acceptance.
function acceptedRetention(f, id) {
  const row = f.subscriptions.get(id), agreement = { id: randomUUID(), quote_id: randomUUID(), intent_id: randomUUID(),
    store_id: row.store_id, owner_id: row.owner_id, subscription_id: id, cycle_number: row.current_cycle + 1,
    consent_hash: 'b'.repeat(64) };
  const contract = { version: 1, subscriptionId: id, cycleNumber: agreement.cycle_number, subscriptionTermsHash: row.terms_hash,
    dueAt: row.next_renewal_at, binding: { store_id: row.store_id, owner_id: row.owner_id, account_id: row.account_id,
      shop_id: row.shop_id, shop_domain: row.shop_domain }, totals: { originalGoodsMinor: '10000', goodsMinor: '8000',
      discountMinor: '2000', shippingMinor: '0', priceMinor: '8000', taxMinor: '640', grossMinor: '8640', taxMode: 'exclusive' } };
  agreement.terms_hash = customerRetentionTermsHash(contract);
  f.retentionAgreements.set(agreement.id, agreement);
  const adjustment = { acceptanceId: agreement.id, quoteId: agreement.quote_id, intentId: agreement.intent_id,
    cycleNumber: agreement.cycle_number, termsHash: row.terms_hash, agreementTermsHash: agreement.terms_hash,
    contract, pricing: clone(contract.totals) };
  return { agreement, adjustment, runtime: { configured: true, async ready() { return true; },
    async forCycle() { return clone(adjustment); }, async createCycleCheckout() { return null; },
    assertCheckout() { assert.fail('No retained checkout should reach verification'); },
    async guardAcceptedCycle() { assert.fail('No retained checkout should reach collection'); } } };
}
function assertNoRenewalSideEffects(f, original) {
  assert.equal(f.checkouts.size, 1, 'No baseline or replacement checkout');
  assert.equal(f.provider.fixture.paymentCalls.length, 1, 'No renewal payment');
  assert.equal(f.provider.fixture.quoteCalls.length, original.quoteCalls, 'No renewal quote');
  assert.equal(f.ledger.attempts.size, 1); assert.equal(f.orders.length, 1);
  assert.deepEqual(f.checkouts.get(f.initial.id), original.checkout);
  const next = [...f.cycles.values()].find(c => c.cycle_number === 1);
  assert.equal(next.checkout_id, null); assert.equal(next.submission_started_at, null);
  assert.equal(next.attempt_id, null); assert.equal(next.payment_id, null);
}
for (const mode of ['disabled-flag', 'missing-runtime', 'unavailable-runtime', 'missing-ready', 'missing-executor',
  'throwing-ready', 'null-agreement', 'wrong-agreement', 'missing-pricing', 'forged-pricing', 'null-checkout', 'wrong-checkout-adjustment']) {
  test(`accepted durable retention blocks before checkout/payment with ${mode}`, async () => {
    const f = fixture(); await http(f, async request => {
      const { id } = await started(f, request), accepted = acceptedRetention(f, id);
      const original = { checkout: clone(f.checkouts.get(f.initial.id)), quoteCalls: f.provider.fixture.quoteCalls.length };
      const runtime = { ...accepted.runtime };
      if (mode === 'disabled-flag') { runtime.configured = false; runtime.forCycle = async () => assert.fail('Disabled runtime is not an absence reader'); }
      if (mode === 'unavailable-runtime') runtime.ready = async () => false;
      if (mode === 'missing-ready') delete runtime.ready;
      if (mode === 'missing-executor') delete runtime.createCycleCheckout;
      if (mode === 'throwing-ready') runtime.ready = async () => { throw Error('Synthetic private runtime failure'); };
      if (mode === 'null-agreement') runtime.forCycle = async () => null;
      if (mode === 'wrong-agreement') runtime.forCycle = async () => ({ ...accepted.adjustment, acceptanceId: randomUUID() });
      if (mode === 'missing-pricing') runtime.forCycle = async () => ({ ...accepted.adjustment, pricing: undefined });
      if (mode === 'forged-pricing') runtime.forCycle = async () => ({ ...accepted.adjustment,
        contract: { ...accepted.adjustment.contract, totals: f.terms }, pricing: f.terms });
      if (mode === 'wrong-checkout-adjustment') runtime.createCycleCheckout = async () => ({ created: { id: randomUUID() },
        adjustment: { ...accepted.adjustment, quoteId: randomUUID() } });
      f.controller = createCustomerSubscriptions({ ...f.options, ...(mode === 'missing-runtime' ? {} : { retention: runtime }) });
      assert.equal(f.controller.configured, true, 'Subscription authority is independent');
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id); assert.equal(result.state, 'blocked');
        assert.equal(JSON.stringify(result).includes('private runtime'), false);
      });
      assertNoRenewalSideEffects(f, original); assert.deepEqual(f.retentionAgreements.get(accepted.agreement.id), accepted.agreement);
    });
  });
}
for (const mode of ['schema-read-error', 'agreement-read-error', 'indeterminate-schema']) {
  test(`retention ${mode} is not interpreted as no agreement`, async () => {
    const f = fixture(); await http(f, async request => {
      const { id } = await started(f, request);
      const original = { checkout: clone(f.checkouts.get(f.initial.id)), quoteCalls: f.provider.fixture.quoteCalls.length };
      const query = f.pool.query.bind(f.pool);
      f.pool.query = async (sql, params) => {
        if (sql.includes("to_regclass('mulch_customer_retention_agreements')")) {
          if (mode === 'schema-read-error') throw Error('Synthetic private database failure');
          if (mode === 'indeterminate-schema') return { rows: [{}] };
        }
        if (mode === 'agreement-read-error' && sql.includes('FROM mulch_customer_retention_agreements')) throw Error('Synthetic private database failure');
        return query(sql, params);
      };
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id); assert.equal(result.state, 'blocked');
        assert.equal(JSON.stringify(result).includes('private database'), false);
      });
      assertNoRenewalSideEffects(f, original);
    });
  });
}
for (const mode of ['disabled-runtime', 'missing-runtime', 'absent-optional-table']) {
  test(`ordinary subscription with genuinely no retention keeps authorized renewal path: ${mode}`, async () => {
    const f = fixture(); await http(f, async request => {
      const { id } = await started(f, request), original = clone(f.checkouts.get(f.initial.id));
      const runtime = { configured: false, async ready() { assert.fail('No agreement needs no execution runtime'); },
        async forCycle() { assert.fail('Injected runtime must not determine durable absence'); } };
      if (mode === 'absent-optional-table') {
        const query = f.pool.query.bind(f.pool);
        f.pool.query = async (sql, params) => sql.includes("to_regclass('mulch_customer_retention_agreements')")
          ? { rows: [{ agreements: null }] } : query(sql, params);
      }
      f.controller = createCustomerSubscriptions({ ...f.options, ...(mode === 'missing-runtime' ? {} : { retention: runtime }) });
      await withCycleClock(f, id, async () => {
        const result = await f.controller.processSubscription(id); assert.equal(result.state, 'active', JSON.stringify(result));
        assert.equal(result.currentCycle, 1); await f.controller.processSubscription(id);
      });
      assert.equal(f.provider.fixture.paymentCalls.length, 2); assert.equal(f.checkouts.size, 2); assert.equal(f.orders.length, 2);
      assert.deepEqual(f.checkouts.get(f.initial.id), original);
    });
  });
}

test('public published subscription offer entry exposes only safe offer metadata and creates an unsealed subscription-scoped checkout without one_time permission', async () => {
  const f = fixture({ priceMinor: '200', discountPercent: 0, paymentOperation: 'subscription' });
  const storeId = f.binding.storeId, offerId = f.offer.id;
  const variantId = f.approved.allowed_variants[0];
  const sampleInput = openOrderSnapshot(f.initial, env.PAYLOAD_ENCRYPTION_KEY).input;
  const authCalls = [];
  let createdWithOffer = null;
  f.appRow.name = 'Synthetic Test Store';
  const scopedPolicy = {
    async schemaReady() { return true; },
    async assertAllowed(input) {
      authCalls.push(clone(input));
      if (input.operation !== 'subscription') throw new FeeError('payment_scope_denied', 'Only subscription scope is authorized.', 403);
      return { mode: 'verification', scopes: ['subscription'] };
    },
    async assertReserved() { return { mode: 'verification', operation: 'subscription' }; },
    async withPayment() { assert.fail('Preparing an offer checkout must never reserve or charge a payment'); }
  };
  f.ledger.paymentAuthorization = scopedPolicy;
  f.options.models.fees.paymentAuthorization = scopedPolicy;
  f.options.env = { ...env, TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED: 'yes' };
  const originalCreateWithOffer = f.options.shopperCheckout.createWithOffer;
  f.options.shopperCheckout.createWithOffer = async (targetStoreId, input, selectedOffer) => {
    createdWithOffer = { storeId: targetStoreId, input: clone(input), selectedOffer: clone(selectedOffer) };
    const created = await originalCreateWithOffer(targetStoreId, input, selectedOffer);
    return { id: created.id, token: 'A'.repeat(43), summary: { storeName: f.appRow.name } };
  };
  f.controller = createCustomerSubscriptions(f.options);
  await http(f, async request => {
    const read = await request(`/api/customer-subscriptions/stores/${storeId}/offers/${offerId}`);
    assert.equal(read.status, 200, JSON.stringify(read));
    assert.equal(read.data.available, true);
    assert.equal(read.data.storeId, storeId);
    assert.equal(read.data.storeName, 'Synthetic Test Store');
    assert.equal(read.data.offerId, offerId);
    assert.equal(read.data.offerVersion, 1);
    assert.equal(read.data.catalogUnitMinor, '200');
    assert.equal(read.data.unitGoodsMinor, '200');
    assert.deepEqual(read.data.allowedVariants, [variantId]);
    assert.equal(JSON.stringify(read.data).includes(f.binding.accountId), false, 'Never expose provider account IDs publicly');
    assert.equal(JSON.stringify(read.data).includes(f.binding.email), false, 'Never expose merchant emails publicly');
    assert.equal(createdWithOffer, null);
    assert.equal(f.provider.fixture.paymentCalls.length, 0);

    const badOrigin = await request(`/api/customer-subscriptions/stores/${storeId}/offers/${offerId}/checkouts`, {
      method: 'POST', headers: { Origin: 'https://evil.example.test' },
      body: { requestId: randomUUID(), confirmed: true, variantId, quantity: 1, billing: sampleInput.billing, shippingAddress: sampleInput.shippingAddress }
    });
    assert.equal(badOrigin.status, 403);

    const unconfirmed = await request(`/api/customer-subscriptions/stores/${storeId}/offers/${offerId}/checkouts`, {
      method: 'POST',
      body: { requestId: randomUUID(), confirmed: false, variantId, quantity: 1, billing: sampleInput.billing, shippingAddress: sampleInput.shippingAddress }
    });
    assert.equal(unconfirmed.status, 400);

    const reqId = randomUUID();
    const created = await request(`/api/customer-subscriptions/stores/${storeId}/offers/${offerId}/checkouts`, {
      method: 'POST',
      body: { requestId: reqId, confirmed: true, variantId, quantity: 1, billing: sampleInput.billing, shippingAddress: sampleInput.shippingAddress }
    });
    assert.equal(created.status, 201, JSON.stringify(created));
    assert.equal(created.data.offerId, offerId);
    assert.equal(created.data.token, 'A'.repeat(43));
    assert.equal(created.data.chargePerformed, false);
    assert.equal(created.data.enrollmentPath, `/customer-subscriptions/checkouts/${created.data.id}/offers/${offerId}`);
    assert.deepEqual(createdWithOffer.selectedOffer, { offerId, offerVersion: 1 });
    assert.deepEqual(createdWithOffer.input.items, [{ variantId, quantity: 1 }]);
    assert.equal(createdWithOffer.input.requestId, reqId);
    assert.equal(f.provider.fixture.paymentCalls.length, 0);
    assert.ok(authCalls.length >= 2 && authCalls.every(call => call.operation === 'subscription'));

    f.offer.status = 'configured';
    const unpublishedRead = await request(`/api/customer-subscriptions/stores/${storeId}/offers/${offerId}`);
    assert.equal(unpublishedRead.status, 404);
    const unpublishedCreate = await request(`/api/customer-subscriptions/stores/${storeId}/offers/${offerId}/checkouts`, {
      method: 'POST',
      body: { requestId: randomUUID(), confirmed: true, variantId, quantity: 1, billing: sampleInput.billing, shippingAddress: sampleInput.shippingAddress }
    });
    assert.equal(unpublishedCreate.status, 404);
  });
});

test('scoped Cycle 0 start passes its reserved attemptId into guardInitialCheckout so the verification grant budget is not double-counted', async () => {
  // Reproduce a $5.00 verification grant with $2.17 already reserved and a
  // $2.16 Cycle 0 subscription ($4.33 <= $5.00). Without attemptId on the
  // post-reservation guardInitialCheckout call inside currentInitial(), the
  // budget check double-counts the reserved $2.16 ($6.49 > $5.00) and turns
  // Cycle 0 into provider_outcome_unknown before POST /payments is called.
  const f = fixture({ priceMinor: '200', discountPercent: 0, shippingMinor: '0', taxRate: 800, paymentOperation: 'subscription' });
  const maxGrossMinor = 500n;
  const reservations = new Map([['prior-attempt-m1c', { grossMinor: '217', operation: 'one_time' }]]);
  const reservedGross = () => [...reservations.values()].reduce((sum, item) => sum + BigInt(item.grossMinor), 0n);
  const scope = scopedInitial(f, {
    async assertAllowed(input) {
      scope.assertions.push(clone(input));
      assert.equal(input.operation, 'subscription');
      const prior = input.attemptId ? reservations.get(input.attemptId) : null;
      const add = prior ? 0n : BigInt(input.grossMinor ?? '0');
      if (reservedGross() + add > maxGrossMinor) {
        throw new FeeError('payment_authorization_blocked', 'Verification payment budget exhausted.', 403);
      }
    },
    async withPayment(input, work) {
      assert.equal(input.operation, 'subscription');
      assert.ok(input.attemptId);
      const prior = reservations.get(input.attemptId);
      const add = prior ? 0n : BigInt(input.grossMinor);
      if (reservedGross() + add > maxGrossMinor) {
        throw new FeeError('payment_authorization_blocked', 'Verification payment budget exhausted.', 403);
      }
      reservations.set(input.attemptId, clone(input));
      return work();
    },
    async assertReserved(input) {
      scope.historical.push(clone(input));
      assert.ok(reservations.has(input.attemptId));
    },
  });

  await http(f, async request => {
    const { id } = await enroll(f, request);
    const startedRes = await request(`/api/customer-subscriptions/${id}/start`, {
      method: 'POST',
      body: { confirmed: true, termsHash: f.subscriptions.get(id).terms_hash }
    });
    assert.equal(startedRes.status, 200, JSON.stringify(startedRes));
    assert.equal(startedRes.data.state, 'active', JSON.stringify(startedRes.data));
    assert.equal(startedRes.data.currentCycle, 0);
    assert.equal(f.provider.fixture.chargeCount, 1);
    assert.equal(f.orders.length, 1);
    const attemptRow = [...f.ledger.attempts.values()].find(a => a.command_key === `mulch-checkout-${f.initial.id}`);
    assert.ok(attemptRow, 'Cycle 0 fee attempt must exist');
    assert.equal(attemptRow.status, 'succeeded');
    assert.equal(attemptRow.gross_minor, '216');
    assert.equal(attemptRow.tax_minor, '16');
    assert.equal(attemptRow.fee_minor, '6');
    assert.equal(attemptRow.actual_fee_minor, '6');
    assert.equal(reservations.has(attemptRow.id), true);
    assert.equal(reservedGross(), 433n);
    assert.ok(
      scope.assertions.some(call => call.attemptId === attemptRow.id),
      'Post-reservation currentInitial() guard must pass the reserved attemptId'
    );
  });
});

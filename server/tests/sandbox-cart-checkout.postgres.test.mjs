import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash, createCipheriv, createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { createSandboxCartCheckout, validateSandboxCart } from '../src/sandbox-cart-checkout.js';
import { Models } from '../src/models.js';
import { createShopify } from '../src/shopify.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';
import { cartCheckoutMetadata } from '../src/sandbox-cart-whop.js';
import { SANDBOX_CART_TEST_DESTINATION } from '../src/sandbox-cart-shopify.js';

const fixture = Object.freeze({ MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN,
  WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false', ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false',
  MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_BILLING_ACCOUNT_ID: 'biz_sandboxFixture', MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: 'biz_sandboxFixture',
  MULCH_SANDBOX_CUSTOMER_API_KEY: 'fake-offline-api-key-0000', MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fakeOfflineSigningSecret0000',
  SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: 'mulch-integration-test.myshopify.com', MULCH_SHOPIFY_CLIENT_ID: 'fake-offline-client-0000',
  MULCH_SHOPIFY_CLIENT_SECRET: 'fake-offline-secret-0000', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32,7).toString('base64') });
const hash = value => createHash('sha256').update(value).digest('hex');
const variant = 'gid://shopify/ProductVariant/1001';
const rawCart = () => ({ lines: [{ variantId: variant,quantity: 1 }],discountCodes: [],destination: null,shippingRateHandle: null });
const buyerToken = result => result.customerUrl.split('#token=')[1];
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);

test('missing configuration constructs safely and fails closed before any DB or native calls', async () => {
  const forbidden = new Proxy({}, { get() { throw new Error('forbidden dependency'); } });
  for (const env of [{}, { ...fixture,MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: undefined }, { ...fixture,MULCH_SANDBOX_CUSTOMER_API_KEY: undefined }, { ...fixture,MULCH_SANDBOX: 'YES' }]) {
    const service = createSandboxCartCheckout({ env,pool: forbidden,models: forbidden,shopify: forbidden,entitlements: forbidden });
    assert.equal(service.configured,false);
    assert.equal((await service.status({})).configured,false);
    assert.equal((await service.status({})).attempts.length,0);
    await assert.rejects(service.start({}),{ code: 'sandbox_cart_unconfigured' });
    await assert.rejects(service.quote({},{}),{ code: 'sandbox_cart_unconfigured' });
    await assert.rejects(service.view(randomUUID(),'bad'),{ code: 'sandbox_cart_unconfigured' });
    assert.deepEqual(await service.resumePending(),{ resumed: 0 });
  }
});

test('strict raw carts reject browser prices, extras, custom/gift-card inputs, quantities, duplicates and actual destinations', () => {
  assert.deepEqual(validateSandboxCart(rawCart()),rawCart());
  for (const input of [{ ...rawCart(),total: '0.50' }, { ...rawCart(),sellingPlan: 'x' }, { ...rawCart(),customer: { email: 'buyer@example.invalid' } },
    { ...rawCart(),lines: [{ variantId: variant,quantity: 1,price: '0.50' }] }, { ...rawCart(),lines: [{ variantId: 'custom',quantity: 1 }] },
    { ...rawCart(),lines: [{ variantId: variant,quantity: 21 }] }, { ...rawCart(),lines: [{ variantId: variant,quantity: 1.1 }] },
    { ...rawCart(),lines: [{ variantId: variant,quantity: 1 },{ variantId: variant,quantity: 1 }] },
    { ...rawCart(),discountCodes: ['X','x'] }, { ...rawCart(),discountCodes: ['X','Y','Z','A','B','C'] },
    { ...rawCart(),destination: { ...SANDBOX_CART_TEST_DESTINATION,address1: 'Actual street' } }, { ...rawCart(),shippingRateHandle: 'rate\nunsafe' }]) {
    assert.throws(() => validateSandboxCart(input));
  }
  assert.deepEqual(validateSandboxCart({ ...rawCart(),destination: { ...SANDBOX_CART_TEST_DESTINATION } }).destination,SANDBOX_CART_TEST_DESTINATION);
});

test('isolated PostgreSQL cart lifecycle uses only mocked native providers', { skip: !enabled }, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1','Tests require an explicitly authorized localhost-only PostgreSQL fixture.');
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE,'yes');
  const { Pool } = await import('pg');
  // A fresh randomized schema protects any other localhost fixture from migration/reset side effects.
  const schema = `cart_fixture_${randomUUID().replaceAll('-','')}`;
  const pool = new Pool({ connectionString: url.href,max: 12,options: `-c search_path=${schema}` });
  const owner = randomUUID(),store = randomUUID(),entitlement = randomUUID();
  let allowAccess = true,createFailure = false,paymentFailure = false,unknownWrite = false,foundOrder = null,nativeQuoteOverride = null;
  let creates = 0,writes = 0,reads = 0,quotes = 0,leaseChecks = 0,writeGate = null;
  let leaseDelayAt = 0;
  const providerBindings = [];
  const row = { id: store,owner_id: owner,shop_domain: fixture.SHOPIFY_ALLOWED_SHOPS };
  function nativeQuote(cart) {
    const subtotal = `${cart.lines.reduce((sum,line) => sum + line.quantity * 10,0)}.00`;
    return { version: 1,currencyCode: 'USD',ready: cart.destination === null,taxesIncluded: false,subtotal,shipping: '0.00',tax: '0.00',total: subtotal,totalDiscounts: '0.00',
      lines: cart.lines.map(line => ({ ...line,productId: 'gid://shopify/Product/101',title: 'Offline sandbox variant',originalUnitPrice: '10.00',discountedTotal: `${line.quantity*10}.00`,requiresShipping: false,taxable: false,taxLines: [] })),
      shippingOptions: [],shippingLine: null,taxLines: [],discountCodes: [...cart.discountCodes],destination: cart.destination,
      _native: { apiVersion: '2026-10',discount: null },providerPrivateInput: { marker: 'private-native-mapping-must-not-leak' } };
  }
  const context = { shop: row.shop_domain,shopId: 'gid://shopify/Shop/84411351291',token: 'offline-fake-native-token',deadline: Date.now()+600000 };
  const entitlements = { access: async () => { leaseChecks++; if (leaseChecks === leaseDelayAt) { leaseDelayAt = 0; await wait(450); } return { hasAccess: allowAccess }; },refresh: async () => ({ hasAccess: allowAccess }) };
  const shopify = { status: async () => ({ connected: true,shopId: context.shopId,scopes: ['read_products','write_draft_orders','write_orders'] }),
    withSandboxCartAccess: async (current,work,options) => { assert.equal(current.id,store);assert.equal(current.owner_id,owner);assert.equal(typeof options.quote,'boolean');return work({ ...context,deadline: Date.now()+30000 }); },
    withSandboxOrderAccess: async (current,work) => { assert.equal(current.id,store);assert.equal(current.owner_id,owner);return work({ ...context,deadline: Date.now()+30000 }); } };
  const adapter = { catalog: async () => ({ variants: [{ variantId: variant,productId: 'gid://shopify/Product/101',title: 'Fixture',variantTitle: 'Default',price: '10.00',currencyCode: 'USD',requiresShipping: false,taxable: false,private: 'hidden' }],truncated: false }),
    quote: async (ctx,cart) => { quotes++;assert.equal(ctx.shopId,context.shopId);return nativeQuoteOverride || nativeQuote(cart); },
    create: async (ctx,input) => { writes++;assert.equal(Object.keys(input).sort().join(','),'checkoutId,quote');if (writeGate) await writeGate;if (unknownWrite) throw new Error('private-native-secret-and-address');
      return { id: `gid://shopify/Order/${1000+writes}`,test: true,currencyCode: 'USD',total: input.quote.total,name: 'Offline TEST proof',customerAddress: 'private-must-not-persist' }; },
    reconcile: async () => { reads++;return foundOrder; } };
  async function fixtureQuote(expiresAt) {
    const id = randomUUID(),q = nativeQuote(rawCart()),serialized = JSON.stringify(q),iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',Buffer.from(fixture.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY,'base64'),iv);
    cipher.setAAD(Buffer.from(`mulch-sandbox-cart:v1:${row.shop_domain}:${store}:${id}:quote`));
    const bytes = Buffer.concat([cipher.update(serialized,'utf8'),cipher.final()]);
    const ciphertext = ['v1',iv.toString('base64'),cipher.getAuthTag().toString('base64'),bytes.toString('base64')].join('.');
    await pool.query("INSERT INTO mulch_sandbox_cart_quotes(id,store_id,owner_id,quote_ciphertext,quote_hash,created_at,expires_at) VALUES($1,$2,$3,$4,$5,now()-interval '20 minutes',$6)",[id,store,owner,ciphertext,hash(serialized),expiresAt]);
    return id;
  }
  const whop = { create: async a => { creates++;const binding = { id: a.id,account: a.account_id,hash: a.quote_hash,quote: JSON.stringify(a.quote) };providerBindings.push(binding);
      assert.equal(hash(JSON.stringify(a.quote)),a.quote_hash);assert.equal(a.account_id,fixture.MULCH_BILLING_ACCOUNT_ID);assert.equal(a.state,'creating');assert.ok(a.pay_started_at);
      if (createFailure) throw new Error('private-whop-token');return { id: `ch_${a.id.replaceAll('-','')}`,variantId: 'plan_cartFixture',purchaseUrl: `https://sandbox.whop.com/checkout/ch_${a.id.replaceAll('-','')}` }; },
    payment: async a => { if (paymentFailure) throw new Error('private-current-payment-secret');return { id: a.payment_id,amount: a.quote.total,currencyCode: 'USD',paidAt: new Date(Date.now()-1).toISOString(),environment: 'sandbox' }; } };
  let service;
  const dbAttempt = async id => (await pool.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE id=$1',[id])).rows[0];
  const event = (a,changes = {}) => ({ id: randomUUID(),paymentId: `pay_${a.id.replaceAll('-','')}`,checkoutId: a.id,accountId: a.account_id,
    checkoutConfigurationId: a.checkout_configuration_id,metadata: cartCheckoutMetadata(a),hash: hash(`offline-signed-event:${a.id}`),...changes });
  async function deliver(a,changes = {}) {
    const previous = allowAccess;allowAccess = false; // Suspend background processing, not signed intake.
    try { const result = await service.receiveVerified(event(a,changes));await wait(30);return result; } finally { allowAccess = previous; }
  }
  async function draft(cart = rawCart()) { const q = await service.quote(row,cart);return service.create(row,{ quoteId: q.id,requestId: randomUUID() }); }
  async function payable(cart = rawCart()) { const d = await draft(cart);await service.pay(d.id,{ token: buyerToken(d),requestId: randomUUID() });return { draft: d,attempt: await dbAttempt(d.id) }; }
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const relative of ['../migrations/000_auth.sql','../migrations/001_entitlements.sql','../../fee-service/migrations/001_fee_ledger.sql','../migrations/002_app.sql','../migrations/003_shopify.sql','../migrations/004_sandbox_customer_checkout.sql','../migrations/005_sandbox_cart_checkout.sql']) {
      await pool.query(await readFile(new URL(relative,import.meta.url),'utf8'));
    }
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Offline cart fixture','email',now())",[owner]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Fresh offline cart fixture',$3,'US')",[store,owner,row.shop_domain]);
    await pool.query("INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at) VALUES($1,$2,'mem_cartFixture','mber_cartFixture','user_cartFixture','biz_sandboxFixture','plan_subscriptionFixture','pay_subscriptionFixture','premium','active',true,$3,now()+interval '1 day',now(),now()+interval '60 seconds')",[entitlement,owner,store]);
    const models = new Models(pool,{});
    service = createSandboxCartCheckout({ pool,env: fixture,models,entitlements,shopify,adapter,whop });
    assert.equal(service.configured,true);

    await t.test('catalog and native quote are whitelisted; encrypted destination and whole private mapping persist without leaking', async () => {
      const catalog = await service.catalog(row);assert.equal(catalog.variants.length,1);assert.equal(JSON.stringify(catalog).includes('hidden'),false);
      const q = await service.quote(row,{ ...rawCart(),destination: { ...SANDBOX_CART_TEST_DESTINATION } });
      assert.equal(q.ready,false);assert.equal(JSON.stringify(q).includes('private-native'),false);assert.equal(q.total,'10.00');
      const stored = (await pool.query('SELECT * FROM mulch_sandbox_cart_quotes WHERE id=$1',[q.id])).rows[0];
      assert.equal(JSON.stringify(stored).includes(SANDBOX_CART_TEST_DESTINATION.address1),false);assert.equal(JSON.stringify(stored).includes('private-native'),false);
      await assert.rejects(pool.query("UPDATE mulch_sandbox_cart_quotes SET quote_hash=$2 WHERE id=$1",[q.id,'a'.repeat(64)]),{ code: '23514' });
      nativeQuoteOverride = { ...nativeQuote(rawCart()),total: '0.01',subtotal: '0.01',lines: [{ ...nativeQuote(rawCart()).lines[0],discountedTotal: '0.01' }] };
      await assert.rejects(service.quote(row,rawCart()),{ code: 'sandbox_cart_quote_invalid' });nativeQuoteOverride = null;
    });

    let first;
    await t.test('owner creation is a draft only and idempotent; changed initial quote conflicts and buyer token stays out of safe status', async () => {
      const q = await service.quote(row,rawCart());const requestId = randomUUID();const before = creates;
      first = await service.create(row,{ quoteId: q.id,requestId });assert.equal(first.state,'draft');assert.equal(creates,before);assert.match(buyerToken(first),/^[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(await service.create(row,{ quoteId: q.id,requestId }),first);
      const another = await service.quote(row,rawCart());await assert.rejects(service.create(row,{ quoteId: another.id,requestId }),{ code: 'sandbox_cart_request_conflict' });
      const a = await dbAttempt(first.id);assert.equal(a.buyer_token_hash,hash(buyerToken(first)));assert.equal(JSON.stringify(a).includes(buyerToken(first)),false);
      assert.equal(JSON.stringify(await service.status(row)).includes(buyerToken(first)),false);
    });

    await t.test('capabilities are bound to one id, expire, and public start never calculates or creates checkout on mount', async () => {
      const beforeQuotes = quotes,beforeCreates = creates;const requestId = randomUUID();
      const raw = await service.start({ storeId: store,requestId,lines: rawCart().lines });assert.equal(raw.quote,null);assert.equal(quotes,beforeQuotes);assert.equal(creates,beforeCreates);
      assert.deepEqual(await service.start({ storeId: store,requestId,lines: rawCart().lines }),raw);
      await assert.rejects(service.start({ storeId: store,requestId,lines: [{ variantId: variant,quantity: 2 }] }),{ code: 'sandbox_cart_request_conflict' });
      await assert.rejects(service.view(raw.id,buyerToken(first)),{ code: 'sandbox_cart_capability_invalid' });
      assert.equal((await service.view(raw.id,buyerToken(raw))).state,'draft');
      await assert.rejects(service.pay(raw.id,{ token: buyerToken(raw),requestId: randomUUID() }),{ code: 'sandbox_cart_quote_not_ready' });
      const a = await dbAttempt(raw.id);const initialHash = a.request_hash;
      const quoted = await service.buyerQuote(raw.id,{ token: buyerToken(raw),cart: rawCart() });assert.equal(quoted.quote.ready,true);
      assert.equal((await dbAttempt(raw.id)).request_hash,initialHash);
      await assert.rejects(service.view(first.id,'!'.repeat(43)),{ code: 'sandbox_cart_capability_invalid' });
    });

    await t.test('buyer quote replaces only the mutable draft binding and cannot change the initial request hash', async () => {
      const a = await dbAttempt(first.id);const oldQuote = a.quote_id;
      const result = await service.buyerQuote(first.id,{ token: buyerToken(first),cart: { ...rawCart(),lines: [{ variantId: variant,quantity: 2 }] } });
      assert.notEqual(result.quote.id,oldQuote);assert.equal(result.quote.total,'20.00');assert.equal((await dbAttempt(first.id)).request_hash,a.request_hash);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_quotes WHERE id=$1',[oldQuote])).rows[0].n,1);
    });

    await t.test('payment duplicate and provider failure retry reuse one frozen quote/account/provider identity forever', async () => {
      const requestId = randomUUID();const before = creates;createFailure = true;
      await assert.rejects(service.pay(first.id,{ token: buyerToken(first),requestId }),{ code: 'sandbox_cart_provider_unavailable' });
      let a = await dbAttempt(first.id);assert.equal(a.state,'creating');assert.ok(a.pay_started_at);assert.equal(creates,before+1);
      await assert.rejects(service.buyerQuote(first.id,{ token: buyerToken(first),cart: rawCart() }),{ code: 'sandbox_cart_quote_frozen' });
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_checkouts SET quote_hash=$2 WHERE id=$1',[first.id,'c'.repeat(64)]),{ code: '23514' });
      createFailure = false;const paid = await service.pay(first.id,{ token: buyerToken(first),requestId });assert.equal(paid.state,'checkout_ready');
      assert.deepEqual(providerBindings.at(-1),providerBindings.at(-2));
      assert.deepEqual(await service.pay(first.id,{ token: buyerToken(first),requestId }),paid);assert.equal(creates,before+2);
      assert.equal(JSON.stringify(paid).includes('private-whop'),false);
      await assert.rejects(service.pay(first.id,{ token: buyerToken(first),requestId,paymentId: 'pay_browserFake' }),{ code: 'sandbox_cart_input_invalid' });
      const beforeWrites = writes;assert.equal((await service.process(row,first.id)).state,'checkout_ready');assert.equal(writes,beforeWrites);
      await assert.rejects(service.process({ ...row,id: randomUUID() },first.id),{ code: 'sandbox_cart_not_found' });
    });

    await t.test('signed event binding, durable duplicate receipt and cross-flow event conflicts', async () => {
      const a = await dbAttempt(first.id);const id = randomUUID();
      await assert.rejects(service.receiveVerified(event(a,{ metadata: { ...cartCheckoutMetadata(a),mulch_quote_hash: 'd'.repeat(64) } })),{ code: 'sandbox_cart_webhook_binding_invalid' });
      await assert.rejects(service.receiveVerified(event(a,{ accountId: 'biz_otherFixture' })),{ code: 'sandbox_cart_webhook_binding_invalid' });
      await assert.rejects(service.receiveVerified(event(a,{ checkoutConfigurationId: 'ch_wrongFixture' })),{ code: 'sandbox_cart_webhook_binding_invalid' });
      await assert.rejects(service.receiveVerified(event(a,{ metadata: { ...cartCheckoutMetadata(a),buyerToken: buyerToken(first) } })),{ code: 'sandbox_cart_webhook_binding_invalid' });
      assert.equal((await deliver(a,{ id })).duplicate,false);assert.equal((await deliver(a,{ id })).duplicate,true);
      await assert.rejects(service.receiveVerified(event(a,{ id,hash: 'e'.repeat(64) })),{ code: 'sandbox_cart_webhook_conflict' });
      await assert.rejects(service.receiveVerified(event(a,{ paymentId: 'pay_secondFixture' })),{ code: 'sandbox_cart_payment_conflict' });
      const legacy = randomUUID(),legacyEvent = randomUUID();
      await pool.query('INSERT INTO mulch_sandbox_customer_checkouts(id,store_id,owner_id,request_id,account_id) VALUES($1,$2,$3,$4,$5)',[legacy,store,owner,randomUUID(),fixture.MULCH_BILLING_ACCOUNT_ID]);
      await pool.query('INSERT INTO mulch_sandbox_customer_webhooks(webhook_id,event_hash,checkout_id,payment_id) VALUES($1,$2,$3,$4)',[legacyEvent,'f'.repeat(64),legacy,'pay_legacyFixture']);
      await assert.rejects(service.receiveVerified(event(a,{ id: legacyEvent })),{ code: 'sandbox_cart_webhook_conflict' });
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_webhooks WHERE checkout_id=$1',[a.id])).rows[0].n,1);
    });

    await t.test('current payment verification and signed record precede one TEST write; no fee records or raw provider data', async () => {
      const before = writes;paymentFailure = true;
      const blocked = await service.process(first.id);assert.equal(blocked.state,'blocked');assert.equal(writes,before);assert.equal(JSON.stringify(blocked).includes('private-current'),false);
      paymentFailure = false;const order = await service.process(first.id);assert.equal(order.state,'order_created');assert.equal(order.order.test,true);assert.equal(writes,before+1);
      assert.deepEqual(await service.process(first.id),order);assert.equal(writes,before+1);
      assert.equal(JSON.stringify((await dbAttempt(first.id)).order_data).includes('customerAddress'),false);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_fee_attempts')).rows[0].n,0);
    });

    await t.test('concurrency and unknown write never replay: later reconciliation and restart are read-only', async () => {
      const { draft: d,attempt: a } = await payable();await deliver(a);unknownWrite = true;const beforeWrites = writes;
      let release;writeGate = new Promise(resolve => { release = resolve; });
      const processing = service.process(d.id);
      for (let i=0;i<100 && writes===beforeWrites;i++) await wait(5);
      assert.equal(writes,beforeWrites+1);
      await assert.rejects(service.process(d.id),{ code: 'sandbox_cart_busy' });
      release();assert.equal((await processing).state,'order_uncertain');writeGate = null;unknownWrite = false;
      assert.equal((await service.reconcile(d.id,{ token: buyerToken(d) })).state,'order_uncertain');assert.equal(writes,beforeWrites+1);
      const restart = createSandboxCartCheckout({ pool,env: fixture,models,entitlements,shopify,adapter,whop });const beforeCreates = creates;
      await restart.resumePending();assert.equal(writes,beforeWrites+1);assert.equal(creates,beforeCreates);assert.ok(reads>=2);
      foundOrder = { id: 'gid://shopify/Order/9999',test: true,currencyCode: 'USD',total: '10.00' };
      assert.equal((await restart.reconcile(d.id,{ token: buyerToken(d) })).state,'order_created');assert.equal(writes,beforeWrites+1);foundOrder = null;
    });

    await t.test('revoked current paid lease and native account rebinding fail closed without writes', async () => {
      const { draft: d,attempt: a } = await payable();await deliver(a);const before = writes;
      allowAccess = false;await assert.rejects(service.view(d.id,buyerToken(d)),{ code: 'subscription_required' });await assert.rejects(service.process(d.id),{ code: 'subscription_required' });assert.equal(writes,before);allowAccess = true;
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1',[entitlement]);
      await assert.rejects(service.process(d.id),{ code: 'not_found' });assert.equal(writes,before);
      await pool.query("UPDATE mulch_entitlements SET active=true,verification_expires_at=now()+interval '60 seconds' WHERE id=$1",[entitlement]);
      const swapped = createSandboxCartCheckout({ pool,env: { ...fixture,MULCH_BILLING_ACCOUNT_ID: 'biz_otherFixture',MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: 'biz_otherFixture' },models,entitlements,shopify,adapter,whop });
      await assert.rejects(swapped.view(d.id,buyerToken(d)),{ code: 'sandbox_cart_not_found' });assert.equal(writes,before);assert.ok(leaseChecks>10);
    });

    await t.test('valid encrypted quotes expire before pay, while an already-started Whop retry stays frozen and late payment cannot create an order', async () => {
      const expired = await fixtureQuote(new Date(Date.now()-1000).toISOString());
      await assert.rejects(service.create(row,{ quoteId: expired,requestId: randomUUID() }),{ code: 'sandbox_cart_quote_expired' });
      const short = await fixtureQuote(new Date(Date.now()+150).toISOString());
      const d = await service.create(row,{ quoteId: short,requestId: randomUUID() });
      const requestId = randomUUID();createFailure = true;
      await assert.rejects(service.pay(d.id,{ token: buyerToken(d),requestId }),{ code: 'sandbox_cart_provider_unavailable' });
      await wait(200);createFailure = false;
      assert.equal((await service.pay(d.id,{ token: buyerToken(d),requestId })).state,'checkout_ready');
      assert.deepEqual(providerBindings.at(-1),providerBindings.at(-2));
      const a = await dbAttempt(d.id);await deliver(a);const before = writes;
      assert.equal((await service.process(d.id)).state,'blocked');assert.equal(writes,before);
      const beforePayId = await fixtureQuote(new Date(Date.now()+150).toISOString());
      const beforePay = await service.create(row,{ quoteId: beforePayId,requestId: randomUUID() });await wait(200);
      const beforeCreates = creates;
      await assert.rejects(service.pay(beforePay.id,{ token: buyerToken(beforePay),requestId: randomUUID() }),{ code: 'sandbox_cart_quote_expired' });
      assert.equal(creates,beforeCreates);
    });

    await t.test('quote expiring during the final paid check cannot reserve or call Whop', async () => {
      const quoteId = await fixtureQuote(new Date(Date.now()+300).toISOString());
      const d = await service.create(row,{ quoteId,requestId: randomUUID() });
      const beforeCreates = creates; leaseDelayAt = leaseChecks+3;
      await assert.rejects(service.pay(d.id,{ token: buyerToken(d),requestId: randomUUID() }),{ code: 'sandbox_cart_quote_expired' });
      const saved = await dbAttempt(d.id);
      assert.equal(creates,beforeCreates);assert.equal(saved.state,'draft');assert.equal(saved.pay_started_at,null);
    });

    await t.test('fresh fixture can exercise expired quote/capability and authenticated snapshot tampering without disabling DB immutability', async () => {
      const expiredId = randomUUID();
      // A fictional old record uses ciphertext from a DIFFERENT quote: AAD/id binding must reject it, independently of its supplied hash.
      const valid = (await pool.query('SELECT * FROM mulch_sandbox_cart_quotes LIMIT 1')).rows[0];
      await pool.query("INSERT INTO mulch_sandbox_cart_quotes(id,store_id,owner_id,quote_ciphertext,quote_hash,created_at,expires_at) VALUES($1,$2,$3,$4,$5,now()-interval '20 minutes',now()-interval '10 minutes')",[expiredId,store,owner,valid.quote_ciphertext,valid.quote_hash]);
      await assert.rejects(service.create(row,{ quoteId: expiredId,requestId: randomUUID() }),{ code: 'sandbox_cart_snapshot_invalid' });
      const raw = await service.start({ storeId: store,requestId: randomUUID(),lines: rawCart().lines });const a = await dbAttempt(raw.id);
      const expiredBuyer = randomUUID();const expiredTokenHash = hash('A'.repeat(43));
      await pool.query("INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,buyer_token_hash,buyer_expires_at,account_id,created_at) VALUES($1,$2,$3,$4,$5,$6,now()-interval '1 second',$7,now()-interval '3 hours')",[expiredBuyer,store,owner,randomUUID(),a.request_hash,expiredTokenHash,fixture.MULCH_BILLING_ACCOUNT_ID]);
      await assert.rejects(service.view(expiredBuyer,'A'.repeat(43)),{ code: 'sandbox_cart_capability_invalid' });
    });

    await t.test('durable rate limit counts only new sessions, and privacy cleanup cascades new tables', async () => {
      for (;;) {
        const count = (await pool.query("SELECT count(*)::int AS n FROM mulch_sandbox_cart_checkouts WHERE store_id=$1 AND created_at>clock_timestamp()-interval '1 hour'",[store])).rows[0].n;
        if (count>=30) break;
        await service.start({ storeId: store,requestId: randomUUID(),lines: rawCart().lines });
      }
      await assert.rejects(service.start({ storeId: store,requestId: randomUUID(),lines: rawCart().lines }),{ code: 'sandbox_cart_rate_limit' });
      const existing = (await pool.query("SELECT * FROM mulch_sandbox_cart_checkouts WHERE state='draft' AND quote_id IS NULL AND created_at>clock_timestamp()-interval '1 hour' LIMIT 1")).rows[0];
      assert.equal((await service.start({ storeId: store,requestId: existing.request_id,lines: rawCart().lines })).id,existing.id);
      await pool.query("INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain,shop_id,status) VALUES($1,$2,$3,$4,'authorization_pending')",[store,owner,row.shop_domain,context.shopId]);
      const markers = (await pool.query('SELECT id,quote_hash,payment_id,order_write_started_at,order_id,state FROM mulch_sandbox_cart_checkouts ORDER BY id')).rows;
      const oldCipher = (await pool.query('SELECT id,quote_ciphertext FROM mulch_sandbox_cart_quotes LIMIT 1')).rows[0];
      const privacy = createShopify({ pool,env: fixture,models });
      const body = JSON.stringify({ shop_id: 84411351291,shop_domain: row.shop_domain });
      const req = Readable.from([Buffer.from(body)]); req.method = 'POST';
      req.headers = { 'content-type': 'application/json','x-shopify-topic': 'shop/redact','x-shopify-shop-domain': row.shop_domain,
        'x-shopify-shop-id': '84411351291','x-shopify-webhook-id': randomUUID(),'x-shopify-api-version': '2026-10',
        'x-shopify-hmac-sha256': createHmac('sha256',fixture.MULCH_SHOPIFY_CLIENT_SECRET).update(body).digest('base64') };
      const beforeCreates = creates,beforeWrites = writes;
      assert.equal((await privacy.webhook(req)).acknowledged,true);
      assert.deepEqual((await pool.query('SELECT id,quote_hash,payment_id,order_write_started_at,order_id,state FROM mulch_sandbox_cart_checkouts ORDER BY id')).rows,markers);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM mulch_sandbox_cart_quotes WHERE redacted_at IS NULL OR quote_ciphertext<>'redacted'")).rows[0].n,0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_checkouts WHERE redacted_at IS NULL OR cart_input_ciphertext IS NOT NULL OR purchase_url IS NOT NULL')).rows[0].n,0);
      await assert.rejects(service.view(first.id,buyerToken(first)),{ code: 'sandbox_cart_not_found' });
      await assert.rejects(service.process(markers[0].id),{ code: 'sandbox_cart_not_found' });
      assert.deepEqual((await service.status(row)).attempts,[]);assert.equal((await service.status(row)).quoteReady,false);
      assert.deepEqual(await service.resumePending(),{ resumed: 0 });assert.equal(creates,beforeCreates);assert.equal(writes,beforeWrites);
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_checkouts SET redacted_at=NULL WHERE id=$1',[markers[0].id]),{ code: '23514' });
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_quotes SET redacted_at=NULL,quote_ciphertext=$2 WHERE id=$1',[oldCipher.id,oldCipher.quote_ciphertext]),{ code: '23514' });
      // Delete only this fresh isolated fixture's legacy rows so their preexisting noncascade FKs do not impede cleanup.
      await pool.query('DELETE FROM mulch_sandbox_customer_webhooks');await pool.query('DELETE FROM mulch_sandbox_customer_checkouts');
      await pool.query('UPDATE mulch_entitlements SET store_id=NULL WHERE id=$1',[entitlement]);
      await pool.query('DELETE FROM mulch_shopify_connections WHERE store_id=$1',[store]);
      await pool.query('DELETE FROM mulch_app_stores WHERE id=$1',[store]);
      for (const table of ['mulch_sandbox_cart_quotes','mulch_sandbox_cart_checkouts','mulch_sandbox_cart_webhooks']) assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n,0);
    });
  } finally {
    allowAccess = false;await wait(50);
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); }
  }
});

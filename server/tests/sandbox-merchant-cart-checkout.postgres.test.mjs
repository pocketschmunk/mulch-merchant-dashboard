import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash, createCipheriv } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createSandboxCartCheckout } from '../src/sandbox-cart-checkout.js';
import { createSandboxCartFees } from '../src/sandbox-cart-fees.js';
import { createSandboxCartWhop, cartCheckoutMetadata } from '../src/sandbox-cart-whop.js';
import { SANDBOX_CART_TEST_DESTINATION } from '../src/sandbox-cart-shopify.js';
import { sandboxWhopConfiguration, SANDBOX_ORIGIN, SANDBOX_WHOP_BASE } from '../src/sandbox-whop.js';
import { Models } from '../src/models.js';
import { POLICY_VERSION } from '../src/fees.js';

// Synthetic data only. No listener, live transport, credentials, or production DB fallback.
// The parent alone runs tools/test-isolated.sh, sequentially, with its disposable local PG.
const ROOT = 'biz_ErfFBxmtTYn871';
const PRODUCTION = 'biz_9mMz04b8KEJcd7';
const SHOP = 'mulch-integration-test.myshopify.com';
const SHOP_ID = 'gid://shopify/Shop/84411351291';
const VARIANT = 'gid://shopify/ProductVariant/1001';
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const hash = value => createHash('sha256').update(value).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const token = draft => draft.customerUrl.split('#token=')[1];
const money = amount => ({ amount, currency: 'usd', decimals: 2 });
const env = Object.freeze({
  MULCH_SANDBOX: 'yes', MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', MULCH_SANDBOX_MERCHANT_CART_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox', RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',
  APP_ORIGIN: SANDBOX_ORIGIN, PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN,
  WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false',
  MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_BILLING_ACCOUNT_ID: ROOT, MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: ROOT,
  MULCH_SANDBOX_CUSTOMER_API_KEY: 'fake-offline-merchant-cart-api-key',
  MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fakeOfflineParentCartSecret0000',
  MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET: 'ws_fakeOfflineNewMerchantCartSecret0000',
  SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: SHOP, MULCH_SHOPIFY_CLIENT_ID: 'fake-offline-client-0000',
  MULCH_SHOPIFY_CLIENT_SECRET: 'fake-offline-secret-0000', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 23).toString('base64'),
});
const cart = () => ({ lines: [{ variantId: VARIANT, quantity: 1 }], discountCodes: ['FIXTURE'],
  destination: { ...SANDBOX_CART_TEST_DESTINATION }, shippingRateHandle: 'offline-fictional-rate' });
function nativeQuote(input) {
  return { version: 1, currencyCode: 'USD', ready: true, taxesIncluded: true,
    subtotal: '9.00', shipping: '1.00', tax: '0.80', total: '10.00', totalDiscounts: '3.00',
    lines: input.lines.map(line => ({ ...line, productId: 'gid://shopify/Product/101', title: 'Fictional TEST variant',
      originalUnitPrice: '11.00', discountedTotal: '9.00', requiresShipping: true, taxable: true,
      taxLines: [{ title: 'Fictional included tax', rate: '0.08', price: '0.72', channelLiable: false }] })),
    shippingOptions: [{ handle: 'offline-fictional-rate', title: 'Fictional shipping', price: '2.00' }],
    shippingLine: { handle: input.shippingRateHandle, title: 'Fictional shipping', originalPrice: '2.00', discountedPrice: '1.00',
      taxLines: [{ title: 'Fictional included tax', rate: '0.08', price: '0.08', channelLiable: false }] },
    taxLines: [{ title: 'Fictional included tax', rate: '0.08', price: '0.80', channelLiable: false }],
    discountCodes: [...input.discountCodes], destination: { ...input.destination },
    _native: { offline: true, privateMapping: 'fictional-private-native-mapping' } };
}
function error(code) { return Object.assign(new Error('Synthetic fixture rejection'), { code, status: 409 }); }
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) { assert.ok(Date.now() < deadline, 'Synthetic background intake must finish'); await wait(5); }
}

async function fixture(t, { legacy = false } = {}) {
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE, 'yes');
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1', 'Only parent-authorized disposable localhost PG is permitted.');
  const { Pool } = await import('pg');
  const schema = `merchant_cart_fixture_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: url.href, max: 12, options: `-c search_path=${schema}` });
  const owner = randomUUID(), store = randomUUID(), entitlement = randomUUID();
  const child = `biz_offlineChild${store.replaceAll('-', '')}`;
  const row = { id: store, owner_id: owner, shop_domain: SHOP };
  const f = { pool, row, child, entitlement, posts: [], paymentReads: 0, feeReads: 0, quotes: 0, writes: 0, reads: 0,
    bindingChecks: 0, nativeLocked: false, pauseProcessing: false, paused: 0, evidenceReady: true,
    createFailure: false, unknownWrite: false, foundOrder: null, nativePaymentPatch: null, actualFeeMinor: null, pendingFeeLine: false };
  t.after(async () => { try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); } });
  await pool.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql',
    '../migrations/002_app.sql', '../migrations/003_shopify.sql', '../migrations/004_sandbox_customer_checkout.sql',
    '../migrations/005_sandbox_cart_checkout.sql', '../migrations/006_sandbox_merchant_onboarding.sql']) {
    await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Fictional merchant cart fixture','email',now())", [owner]);
  await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Fictional merchant cart fixture',$3,'US')", [store, owner, SHOP]);
  await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,
    provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
    VALUES($1,$2,'mem_offlineMerchantCart','mber_offlineMerchantCart','user_offlineMerchantCart','biz_offlineSubscription',
    'plan_offlineSubscription','pay_offlineSubscription','premium','active',true,$3,now()+interval '1 day',now(),now()+interval '60 seconds')`, [entitlement, owner, store]);
  await pool.query('INSERT INTO mulch_app_consents(id,store_id,user_id,policy_version) VALUES($1,$2,$3,$4)', [randomUUID(), store, owner, POLICY_VERSION]);
  const createRequest = { email: 'main@mulchcheckout.com', title: `Mulch ${store.slice(0, 8)}`, country: 'us', external_id: `mulch-store:${store}`,
    metadata: { mulch_store_id: store }, send_customer_emails: false };
  const evidence = { version: 1, verification_approved: false, card_test_eligible: true, account_country_matches: true,
    native_shop_id: SHOP_ID, native_shop_domain: SHOP, offline_fixture_only: true };
  await pool.query(`INSERT INTO mulch_sandbox_merchant_accounts(store_id,owner_id,parent_account_id,external_id,email,country,shop_domain,shop_id,
    account_id,state,create_request,idempotency_key,evidence,last_checked_at)
    VALUES($1,$2,$3,$4,'main@mulchcheckout.com','us',$5,$6,$7,'bound',$8::jsonb,$9,$10::jsonb,clock_timestamp())`,
  [store, owner, ROOT, createRequest.external_id, SHOP, SHOP_ID, child, JSON.stringify(createRequest), `mulch-sandbox-merchant-v1:${store}`, JSON.stringify(evidence)]);
  f.attempt = async id => (await pool.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE id=$1', [id])).rows[0];
  f.seedQuote = async expiresAt => {
    const id = randomUUID(), quote = nativeQuote(cart()), serialized = JSON.stringify(quote), iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(env.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY, 'base64'), iv);
    cipher.setAAD(Buffer.from(`mulch-sandbox-cart:v1:${SHOP}:${store}:${id}:quote`));
    const bytes = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
    const ciphertext = ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), bytes.toString('base64')].join('.');
    await pool.query("INSERT INTO mulch_sandbox_cart_quotes(id,store_id,owner_id,quote_ciphertext,quote_hash,created_at,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()-interval '20 minutes',$6)",
      [id, store, owner, ciphertext, hash(serialized), expiresAt]);
    return id;
  };
  if (legacy) {
    const id = randomUUID(), quoteId = await f.seedQuote(new Date(Date.now() + 600000).toISOString());
    const q = (await pool.query('SELECT quote_hash FROM mulch_sandbox_cart_quotes WHERE id=$1', [quoteId])).rows[0];
    const proof = { id: 'gid://shopify/Order/8001', test: true, currencyCode: 'USD', total: '10.00' };
    await pool.query(`INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,quote_id,quote_hash,buyer_token_hash,
      buyer_expires_at,account_id,state,pay_request_id,pay_started_at,checkout_configuration_id,variant_id,purchase_url,payment_id,
      payment_verified_at,order_write_started_at,order_id,order_data)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '2 hours',$9,'order_created',$10,now()-interval '1 minute',
      'ch_offlineLegacy','plan_offlineLegacy','https://sandbox.whop.com/checkout/ch_offlineLegacy','pay_offlineLegacy',now(),now(),$11,$12::jsonb)`,
    [id, store, owner, randomUUID(), hash('offline-legacy-request'), quoteId, q.quote_hash, hash('offline-legacy-token'), ROOT, randomUUID(), proof.id, JSON.stringify(proof)]);
    await pool.query('INSERT INTO mulch_sandbox_cart_webhooks(webhook_id,event_hash,checkout_id,payment_id) VALUES($1,$2,$3,$4)',
      ['offlineLegacySignedReceipt', hash('offline-legacy-signed'), id, 'pay_offlineLegacy']);
    f.legacy = await f.attempt(id);
  }
  await pool.query(await readFile(new URL('../migrations/007_sandbox_cart_fees.sql', import.meta.url), 'utf8'));
  const models = new Models(pool, {});
  const entitlements = { access: async () => {
    if (f.pauseProcessing) f.paused++;
    return { hasAccess: !f.pauseProcessing };
  } };
  const onboarding = {
    configured: true,
    binding: async (current, client = pool) => {
      if (f.pauseProcessing) { f.paused++; throw error('synthetic_background_paused'); }
      assert.equal(current.id, store); assert.equal(current.owner_id, owner); assert.equal(current.shop_domain, SHOP);
      await models.storeRow(owner, store, client);
      const binding = (await client.query('SELECT * FROM mulch_sandbox_merchant_accounts WHERE store_id=$1 AND owner_id=$2', [store, owner])).rows[0];
      assert.equal(binding.external_id, `mulch-store:${store}`); assert.equal(binding.parent_account_id, ROOT);
      assert.equal(binding.shop_domain, SHOP); assert.equal(binding.shop_id, SHOP_ID); assert.equal(binding.account_id, child);
      return binding; // Historical DB correlation, never a caller-supplied account or cached foreign store.
    },
    paymentTestBinding: async (current, client = pool) => {
      assert.equal(f.nativeLocked, false, 'Fresh paymentTestBinding runs BEFORE the parent native Shopify lock.');
      f.bindingChecks++;
      const binding = await onboarding.binding(current, client);
      if (!f.evidenceReady || binding.state !== 'bound') throw error('sandbox_merchant_test_not_ready');
      return binding; // Fake active card evidence is not KYC/production activation proof.
    },
  };
  f.onboarding = onboarding;
  f.fees = createSandboxCartFees({ pool, models });
  async function nativeAccess(current, work) {
    assert.equal(current.id, store); assert.equal(current.owner_id, owner); assert.equal(current.shop_domain, SHOP);
    assert.equal(f.nativeLocked, false, 'No nested native Shopify lock.');
    f.nativeLocked = true;
    try { return await work({ shop: SHOP, shopId: SHOP_ID, token: 'fake-offline-native-token', deadline: Date.now() + 30000 }); }
    finally { f.nativeLocked = false; }
  }
  const shopify = { status: async () => ({ connected: true, shopId: SHOP_ID, scopes: ['read_products', 'write_draft_orders', 'write_orders'] }),
    withSandboxCartAccess: nativeAccess, withSandboxOrderAccess: nativeAccess };
  const adapter = {
    quote: async (context, input) => { assert.equal(context.shopId, SHOP_ID); f.quotes++; return nativeQuote(input); },
    create: async (context, input) => {
      assert.equal(context.shopId, SHOP_ID); assert.deepEqual(Object.keys(input).sort(), ['checkoutId', 'quote']);
      const a = await f.attempt(input.checkoutId), fee = await f.fees.get(a);
      assert.ok(a.order_write_started_at, 'Irreversible marker is committed before native TEST write.');
      assert.equal(fee.ready, true, 'A verified exact application fee is required BEFORE any native TEST order.');
      assert.equal(hash(JSON.stringify(input.quote)), a.quote_hash);
      f.writes++; if (f.unknownWrite) throw new Error('fake-private-native-outcome');
      return { id: `gid://shopify/Order/${9000 + f.writes}`, name: 'Fictional TEST order', test: true, currencyCode: 'USD', total: input.quote.total };
    },
    reconcile: async (context, input) => { assert.equal(context.shopId, SHOP_ID); assert.ok((await f.attempt(input.checkoutId)).order_write_started_at); f.reads++; return f.foundOrder; },
  };
  const payments = new Map();
  f.nativePayment = a => {
    if (!payments.has(a.payment_id)) payments.set(a.payment_id, {
      id: a.payment_id, account_id: child, checkout_configuration_id: a.checkout_configuration_id, variant_id: a.variant_id,
      currency: 'usd', status: 'paid', substatus: 'succeeded', billing_reason: 'one_time', metadata: cartCheckoutMetadata({ ...a, fee: f.lastFee }),
      paid_at: new Date().toISOString(), total: money('10.00'), subtotal: money('10.00'), amount_charged: money('10.00'),
      tax_amount: money('0.00'), refunded_amount: money('0.00'),
      line_items: [{ variant_id: a.variant_id, quantity: 1, subtotal: money('10.00') }],
    });
    return payments.get(a.payment_id);
  };
  const fetcher = async (url, options) => {
    assert.ok(url.startsWith(SANDBOX_WHOP_BASE + '/'), 'Transport accepts only the pinned sandbox adapter path.');
    const path = url.slice(SANDBOX_WHOP_BASE.length);
    if (options.method === 'POST') {
      assert.equal(path, '/checkout_configurations');
      const body = JSON.parse(options.body), id = body.metadata.mulch_checkout_id, a = await f.attempt(id), fee = await f.fees.get(a);
      const slot = (await pool.query('SELECT * FROM mulch_sandbox_cart_fee_stores WHERE store_id=$1', [store])).rows[0];
      assert.equal(a.state, 'creating'); assert.ok(a.pay_started_at); assert.ok(a.pay_request_id);
      assert.equal(slot.pending_checkout_id, id); assert.equal(fee.ready, false);
      assert.equal(body.account_id, child); assert.equal(body.variant.account_id, child);
      assert.equal(body.variant.initial_price, 10); assert.equal(body.variant.application_fee_amount, 0.28);
      assert.deepEqual(body.metadata, cartCheckoutMetadata({ ...a, fee }));
      f.posts.push({ body: options.body, key: options.headers['Idempotency-Key'], quoteId: a.quote_id, quoteHash: a.quote_hash });
      f.lastFee = fee;
      if (f.createFailure) return new Response('{"error":{"message":"synthetic provider unavailable"}}', { status: 503 });
      return Response.json({ id: `ch_${id.replaceAll('-', '')}`, account_id: child, mode: 'payment', currency: 'usd',
        metadata: body.metadata, redirect_url: body.redirect_url, purchase_url: `https://sandbox.whop.com/checkout/ch_${id.replaceAll('-', '')}`,
        variant: { ...body.variant, id: `plan_${id.replaceAll('-', '')}` } });
    }
    assert.equal(options.method, 'GET');
    const matched = /^\/payments\/(pay_[A-Za-z0-9]+)(\/fees)?$/.exec(path);
    assert.ok(matched, 'No unexpected native adapter operation or network fallback.');
    const a = (await pool.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE payment_id=$1', [matched[1]])).rows[0];
    const payment = f.nativePayment(a);
    if (matched[2]) {
      f.feeReads++;
      return Response.json({ data: f.actualFeeMinor === null
        ? (f.pendingFeeLine ? [{ origin: 'application_fee', settlement_amount: money('0.28'), collected_at: null }] : [])
        : [{ origin: 'application_fee',
        settlement_amount: money(`${BigInt(f.actualFeeMinor) / 100n}.${(BigInt(f.actualFeeMinor) % 100n).toString().padStart(2, '0')}`), collected_at: payment.paid_at }],
      page_info: { has_next_page: false } });
    }
    f.paymentReads++;
    return Response.json({ ...payment, ...(f.nativePaymentPatch || {}) });
  };
  f.restart = (changes = {}) => createSandboxCartCheckout({ pool, env: changes.env || env, models, entitlements, shopify, adapter,
    merchantOnboarding: Object.hasOwn(changes, 'onboarding') ? changes.onboarding : onboarding,
    whop: createSandboxCartWhop({ ...sandboxWhopConfiguration(changes.env || env), merchantFeesEnabled: true }, fetcher) });
  f.service = f.restart();
  f.draft = async () => {
    const q = await f.service.quote(row, cart());
    return f.service.create(row, { quoteId: q.id, requestId: randomUUID() });
  };
  f.payable = async () => {
    const d = await f.draft(); assert.equal(d.paymentPreparationStarted, false);
    const prepared = await f.service.pay(d.id, { token: token(d), requestId: randomUUID() });
    assert.equal(prepared.paymentPreparationStarted, true);
    return { draft: d, attempt: await f.attempt(d.id) };
  };
  f.event = async (a, changes = {}) => ({ id: randomUUID(), hash: hash(`synthetic-signed:${a.id}`), checkoutId: a.id,
    paymentId: `pay_${a.id.replaceAll('-', '')}`, accountId: child, checkoutConfigurationId: a.checkout_configuration_id,
    metadata: cartCheckoutMetadata({ ...a, fee: await f.fees.get(a) }), ...changes });
  f.deliver = async (a, changes = {}) => {
    const received = await f.service.receiveVerified(await f.event(a, changes));
    // Intake is real; pause only its deferred kick, so explicit process assertions are deterministic.
    // This seam never bypasses a signature/receipt, fee transaction, SQL guard, or order marker.
    const before = f.paused; f.pauseProcessing = true;
    try {
      await until(() => f.paused > before);
      const client = await pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [`mulch-sandbox-cart:${a.id}`]);
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-sandbox-cart:${a.id}`]);
      } finally { client.release(); }
    } finally { f.pauseProcessing = false; }
    return received;
  };
  f.summary = () => f.fees.summary(row);
  f.productionEmpty = async () => {
    for (const table of ['mulch_fee_attempts', 'mulch_fee_stores', 'mulch_fee_events']) {
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0, 'No production fee-ledger writes.');
    }
  };
  return f;
}

test('isolated synthetic merchant-cart checkout contract', { skip: !enabled }, async t => {
  await t.test('new child draft is inert; native frozen tax-inclusive quote supplies the fee', async t => {
    const f = await fixture(t), requestId = randomUUID();
    assert.equal(f.service.merchantFlowEnabled, true);
    const d = await f.service.start({ storeId: f.row.id, requestId, lines: cart().lines });
    assert.equal(d.state, 'draft'); assert.equal(d.quote, null); assert.equal(f.posts.length, 0); assert.equal(f.quotes, 0);
    assert.deepEqual(await f.service.start({ storeId: f.row.id, requestId, lines: cart().lines }), d);
    const initial = await f.attempt(d.id);
    assert.equal(initial.payment_flow, 'merchant-v1'); assert.equal(initial.account_id, f.child); assert.notEqual(initial.account_id, ROOT);
    assert.equal(await f.fees.get(initial), null); assert.equal((await f.summary()).pendingCheckoutId, null);
    const quoted = await f.service.buyerQuote(d.id, { token: token(d), cart: cart() });
    assert.equal(quoted.quote.taxesIncluded, true); assert.equal(quoted.quote.total, '10.00'); assert.equal(quoted.quote.tax, '0.80');
    assert.equal(JSON.stringify(quoted).includes('fictional-private-native-mapping'), false);
    const payRequest = randomUUID(); await f.service.pay(d.id, { token: token(d), requestId: payRequest });
    const a = await f.attempt(d.id), fee = await f.fees.get(a);
    assert.equal(a.request_hash, initial.request_hash); assert.equal(a.pay_request_id, payRequest);
    assert.equal(fee.gross_minor, '1000'); assert.equal(fee.tax_minor, '80'); assert.equal(fee.fee_minor, '28');
    assert.equal(fee.basis_points, 280); assert.equal(fee.policy_version, POLICY_VERSION); assert.equal(fee.account_id, f.child);
    assert.equal(fee.quote_id, a.quote_id); assert.equal(fee.quote_hash, a.quote_hash); assert.equal(fee.ready, false);
    assert.equal(fee.environment, 'sandbox'); assert.equal(fee.productionRevenue, false);
    assert.equal(f.writes, 0); assert.ok(f.bindingChecks >= 2);
    await assert.rejects(f.service.buyerQuote(d.id, { token: token(d), cart: cart() }), { code: 'sandbox_cart_quote_frozen' });
    await assert.rejects(f.pool.query('UPDATE mulch_sandbox_cart_checkouts SET quote_hash=$2 WHERE id=$1', [d.id, 'a'.repeat(64)]), { code: '23514' });
    await f.productionEmpty();
  });

  await t.test('uncertain provider POST retains atomic fee/slot/payment marker and one frozen retry body', async t => {
    const f = await fixture(t), d = await f.draft(), requestId = randomUUID();
    f.createFailure = true;
    await assert.rejects(f.service.pay(d.id, { token: token(d), requestId }), { code: 'sandbox_cart_provider_unavailable' });
    const before = await f.attempt(d.id), fee = await f.fees.get(before);
    assert.equal(before.state, 'creating'); assert.equal(before.pay_request_id, requestId); assert.ok(before.pay_started_at);
    assert.equal((await f.summary()).pendingCheckoutId, d.id); assert.equal(fee.ready, false);
    f.createFailure = false; const restarted = f.restart();
    const result = await restarted.pay(d.id, { token: token(d), requestId: randomUUID() });
    assert.equal(result.state, 'checkout_ready'); assert.deepEqual(f.posts[0], f.posts[1]);
    const after = await f.attempt(d.id);
    assert.equal(after.pay_request_id, requestId); assert.deepEqual(after.pay_started_at, before.pay_started_at);
    assert.deepEqual(await f.fees.get(after), fee);
    assert.deepEqual(await restarted.pay(d.id, { token: token(d), requestId: randomUUID() }), result);
    assert.equal(f.posts.length, 2); assert.equal(f.writes, 0);
    await f.productionEmpty();
  });

  await t.test('quote expiry after the fresh binding check rolls back fee, exclusive slot and initial pay marker together', async t => {
    const f = await fixture(t), expires = Date.now() + 1500;
    const quoteId = await f.seedQuote(new Date(expires).toISOString());
    const d = await f.service.create(f.row, { quoteId, requestId: randomUUID() });
    const original = f.onboarding.paymentTestBinding;
    f.onboarding.paymentTestBinding = async (...args) => {
      const binding = await original(...args);
      await wait(Math.max(0, expires - Date.now() + 25));
      return binding;
    };
    await assert.rejects(f.service.pay(d.id, { token: token(d), requestId: randomUUID() }), { code: 'sandbox_cart_fee_quote_expired' });
    const a = await f.attempt(d.id);
    assert.equal(a.state, 'draft'); assert.equal(a.pay_request_id, null); assert.equal(a.pay_started_at, null);
    assert.equal(await f.fees.get(a), null);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_fee_stores')).rows[0].n, 0);
    assert.equal((await f.summary()).pendingCheckoutId, null); assert.equal(f.posts.length, 0); assert.equal(f.writes, 0);
    await f.productionEmpty();
  });

  await t.test('signed pending collection counts gross once but cannot write/order-success or release the slot', async t => {
    const f = await fixture(t), { draft: d, attempt: a } = await f.payable();
    const receiptId = randomUUID();
    assert.equal((await f.deliver(a, { id: receiptId })).duplicate, false);
    assert.equal((await f.deliver(await f.attempt(d.id), { id: receiptId })).duplicate, true);
    for (const [service, pendingFeeLine] of [[f.service, false], [f.restart(), true]]) {
      f.pendingFeeLine = pendingFeeLine;
      const waiting = await service.process(d.id);
      assert.equal(waiting.state, 'payment_verified'); assert.equal(waiting.order, undefined); assert.match(waiting.message, /application-fee collection/);
      assert.equal(f.writes, 0); assert.equal((await f.attempt(d.id)).order_write_started_at, null);
      const summary = await f.summary();
      assert.equal(summary.lifetimeGrossMinor, '1000'); assert.equal(summary.capturedCount, 1);
      assert.equal(summary.collectedFeeMinor, '0'); assert.equal(summary.pendingCheckoutId, d.id);
      assert.equal((await f.fees.get(await f.attempt(d.id))).ready, false);
    }
    const other = await f.draft(), posts = f.posts.length;
    await assert.rejects(f.service.pay(other.id, { token: token(other), requestId: randomUUID() }), { code: 'sandbox_cart_fee_pending' });
    assert.equal(f.posts.length, posts); assert.equal((await f.attempt(other.id)).pay_started_at, null);
    assert.equal(await f.fees.get(await f.attempt(other.id)), null);
    f.actualFeeMinor = '28';
    const order = await f.service.process(d.id);
    assert.equal(order.state, 'order_created'); assert.equal(order.order.test, true); assert.equal(order.order.total, '10.00'); assert.equal(f.writes, 1);
    const settled = await f.fees.get(await f.attempt(d.id)); assert.equal(settled.ready, true);
    const summary = await f.summary(); assert.equal(summary.lifetimeGrossMinor, '1000'); assert.equal(summary.capturedCount, 1);
    assert.equal(summary.expectedFeeMinor, '28'); assert.equal(summary.collectedFeeMinor, '28'); assert.equal(summary.pendingCheckoutId, null);
    const reads = f.paymentReads; assert.deepEqual(await f.restart().process(d.id), order); assert.equal(f.paymentReads, reads); assert.equal(f.writes, 1);
    const current = await f.attempt(d.id), native = f.nativePayment(current);
    const proof = { id: current.payment_id, amount: '10.00', currencyCode: 'USD', paidAt: native.paid_at, environment: 'sandbox' };
    assert.equal((await f.fees.capture(current, proof, { amountMinor: '28', collectedAt: native.paid_at })).ready, true);
    await assert.rejects(f.fees.capture(current, proof, { amountMinor: '29', collectedAt: native.paid_at }), { code: 'sandbox_cart_fee_receipt_conflict' });
    assert.equal((await f.summary()).capturedCount, 1); await f.productionEmpty();
  });

  await t.test('signed merchant metadata/account/configuration must match exactly before durable receipt acceptance', async t => {
    const f = await fixture(t), { draft: d, attempt: a } = await f.payable(), valid = await f.event(a);
    const metadataChanges = {
      mulch_flow: 'mulch-sandbox-cart-v1', mulch_environment: 'production', mulch_checkout_id: randomUUID(), mulch_store_id: randomUUID(),
      mulch_quote_hash: 'b'.repeat(64), mulch_platform_id: PRODUCTION, mulch_fee_policy: 'foreign-policy',
      mulch_fee_minor: '29', mulch_fee_basis_points: '150', mulch_gross_minor: '999',
    };
    for (const [field, value] of Object.entries(metadataChanges)) {
      await assert.rejects(f.service.receiveVerified({ ...valid, metadata: { ...valid.metadata, [field]: value } }), { code: 'sandbox_cart_webhook_binding_invalid' });
    }
    const { mulch_fee_minor: omitted, ...missingFee } = valid.metadata;
    assert.equal(omitted, '28');
    for (const changes of [{ metadata: missingFee }, { metadata: { ...valid.metadata, buyerToken: token(d) } },
      { accountId: ROOT }, { accountId: PRODUCTION }, { accountId: 'biz_foreignChild' }, { checkoutConfigurationId: 'ch_foreignChild' }]) {
      await assert.rejects(f.service.receiveVerified({ ...valid, ...changes }), { code: 'sandbox_cart_webhook_binding_invalid' });
    }
    assert.equal((await f.attempt(d.id)).payment_id, null);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_webhooks')).rows[0].n, 0);
    assert.equal(f.writes, 0); assert.equal(f.paymentReads, 0); await f.productionEmpty();
  });

  await t.test('signed captured-fund intake survives expired paid access while buyer/pay/process remain fresh-lease guarded', async t => {
    const f = await fixture(t), { draft: d, attempt: a } = await f.payable();
    const event = await f.event(a);
    f.nativePayment({ ...a, payment_id: event.paymentId });
    await f.pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.entitlement]);
    const received = await f.deliver(a, { id: event.id });
    assert.equal(received.accepted, true); assert.equal(received.duplicate, false);
    const stored = await f.attempt(d.id); assert.equal(stored.payment_id, event.paymentId); assert.equal(stored.state, 'payment_received');
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_webhooks WHERE checkout_id=$1', [d.id])).rows[0].n, 1);
    await assert.rejects(f.service.view(d.id, token(d)), { code: 'not_found' });
    await assert.rejects(f.service.pay(d.id, { token: token(d), requestId: randomUUID() }), { code: 'not_found' });
    await assert.rejects(f.service.process(d.id), { code: 'not_found' });
    assert.equal(f.writes, 0); assert.equal(f.paymentReads, 0); assert.equal((await f.summary()).capturedCount, 0);
    await f.pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=$1", [f.entitlement]);
    f.actualFeeMinor = '28'; assert.equal((await f.service.process(d.id)).state, 'order_created'); assert.equal(f.writes, 1);
    await f.productionEmpty();
  });

  await t.test('foreign native child/quote/checkout proof and mismatched actual fee never authorize a TEST write', async t => {
    const f = await fixture(t), { draft: d, attempt: a } = await f.payable(); await f.deliver(a);
    const current = await f.attempt(d.id), native = f.nativePayment(current);
    for (const patch of [{ account_id: 'biz_foreignChild' }, { account_id: ROOT }, { account_id: PRODUCTION },
      { checkout_configuration_id: 'ch_foreignChild' }, { variant_id: 'plan_foreignChild' },
      { metadata: { ...native.metadata, mulch_quote_hash: 'c'.repeat(64) } }, { amount_charged: money('10.01') }]) {
      f.nativePaymentPatch = patch;
      const blocked = await f.service.process(d.id); assert.equal(blocked.state, 'blocked'); assert.equal(blocked.order, undefined);
      assert.equal(f.writes, 0); assert.equal((await f.attempt(d.id)).order_write_started_at, null);
      assert.equal((await f.summary()).capturedCount, 0);
    }
    f.nativePaymentPatch = null; f.actualFeeMinor = '29';
    const mismatched = await f.service.process(d.id);
    assert.notEqual(mismatched.state, 'order_created'); assert.equal(mismatched.order, undefined); assert.equal(f.writes, 0);
    const fee = await f.fees.get(await f.attempt(d.id)); assert.equal(fee.ready, false); assert.equal(fee.issue_code, 'fee_mismatch');
    assert.equal(fee.actual_fee_minor, '29'); assert.equal((await f.summary()).pendingCheckoutId, d.id);
    assert.equal((await f.summary()).capturedCount, 1); assert.equal((await f.summary()).collectedFeeMinor, '0');
    await assert.rejects(f.fees.capture({ ...current, account_id: 'biz_foreignChild' },
      { id: current.payment_id, amount: '10.00', currencyCode: 'USD', paidAt: native.paid_at }, null), { code: 'sandbox_cart_fee_binding_conflict' });
    f.actualFeeMinor = '28'; assert.equal((await f.service.process(d.id)).state, 'order_created');
    assert.equal(f.writes, 1); assert.equal((await f.summary()).capturedCount, 1); await f.productionEmpty();
  });

  await t.test('an uncertain TEST order marker makes restart/retries reconciliation-only, with no recapture or replacement POST', async t => {
    const f = await fixture(t), { draft: d, attempt: a } = await f.payable(); await f.deliver(a);
    f.actualFeeMinor = '28'; f.unknownWrite = true;
    assert.equal((await f.service.process(d.id)).state, 'order_uncertain'); assert.equal(f.writes, 1);
    const marker = (await f.attempt(d.id)).order_write_started_at, summary = await f.summary(), posts = f.posts.length;
    assert.ok(marker); assert.equal(summary.capturedCount, 1); assert.equal(summary.collectedFeeMinor, '28');
    f.unknownWrite = false; const restarted = f.restart();
    assert.equal((await restarted.reconcile(d.id, { token: token(d) })).state, 'order_uncertain');
    await restarted.resumePending(); assert.equal(f.writes, 1); assert.ok(f.reads >= 2); assert.equal(f.posts.length, posts);
    assert.deepEqual((await f.attempt(d.id)).order_write_started_at, marker);
    assert.deepEqual(await f.summary(), summary);
    assert.equal((await restarted.pay(d.id, { token: token(d), requestId: randomUUID() })).state, 'order_uncertain'); assert.equal(f.posts.length, posts);
    f.foundOrder = { id: 'gid://shopify/Order/9999', test: true, currencyCode: 'USD', total: '10.00' };
    const order = await restarted.process(d.id); assert.equal(order.state, 'order_created'); assert.equal(f.writes, 1);
    assert.deepEqual(await restarted.process(d.id), order); assert.deepEqual(await f.summary(), summary); await f.productionEmpty();
  });

  await t.test('migration and enabled merchant service preserve accepted root history without conversion or fee backfill', async t => {
    const f = await fixture(t, { legacy: true }), after = await f.attempt(f.legacy.id);
    const { payment_flow: flow, ...oldFields } = after;
    assert.equal(flow, 'parent-v1'); assert.deepEqual(oldFields, f.legacy); assert.equal(after.account_id, ROOT);
    const beforeReceipt = (await f.pool.query('SELECT * FROM mulch_sandbox_cart_webhooks WHERE checkout_id=$1', [after.id])).rows;
    const result = await f.service.process(after.id); assert.equal(result.state, 'order_created'); assert.equal(result.order.id, after.order_id);
    await f.service.status(f.row); await f.restart().resumePending();
    assert.deepEqual(await f.attempt(after.id), after);
    assert.deepEqual((await f.pool.query('SELECT * FROM mulch_sandbox_cart_webhooks WHERE checkout_id=$1', [after.id])).rows, beforeReceipt);
    assert.equal(await f.fees.get(after), null); assert.equal((await f.summary()).lifetimeGrossMinor, '0');
    assert.equal(f.posts.length, 0); assert.equal(f.writes, 0); assert.equal(f.paymentReads, 0);
    await assert.rejects(f.pool.query("UPDATE mulch_sandbox_cart_checkouts SET payment_flow='merchant-v1' WHERE id=$1", [after.id]), { code: '23514' });
    await assert.rejects(f.pool.query('UPDATE mulch_sandbox_cart_checkouts SET account_id=$2 WHERE id=$1', [after.id, f.child]), { code: '23514' });
    await f.productionEmpty();
  });

  await t.test('requested merchant flag with absent onboarding/new webhook secret fails closed, never creates root fallback', async t => {
    const f = await fixture(t), q = await f.service.quote(f.row, cart());
    for (const changes of [{ onboarding: undefined }, { onboarding: { ...f.onboarding, configured: false } },
      { env: { ...env, MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET: undefined } },
      { env: { ...env, MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET: env.MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET } }]) {
      const service = f.restart(changes);
      // The new-flow request cannot silently use the old root flow. An old secret is not a new-flow credential.
      await assert.rejects(service.start({ storeId: f.row.id, requestId: randomUUID(), lines: cart().lines }), { code: 'sandbox_merchant_cart_unconfigured', status: 503 });
      await assert.rejects(service.create(f.row, { quoteId: q.id, requestId: randomUUID() }), { code: 'sandbox_merchant_cart_unconfigured', status: 503 });
      assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_checkouts')).rows[0].n, 0);
      assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_sandbox_cart_fees')).rows[0].n, 0);
    }
    f.evidenceReady = false;
    await assert.rejects(f.service.start({ storeId: f.row.id, requestId: randomUUID(), lines: cart().lines }), { code: 'sandbox_merchant_test_not_ready' });
    assert.equal(f.posts.length, 0); assert.equal(f.writes, 0); await f.productionEmpty();
  });

  await t.test('fresh consent and historical child binding are rechecked before publishing any pay marker', async t => {
    const f = await fixture(t), d = await f.draft();
    await f.pool.query('DELETE FROM mulch_app_consents WHERE store_id=$1', [f.row.id]);
    const blockedView = await f.service.view(d.id, token(d));
    assert.equal(blockedView.paymentPreparationStarted, false);
    assert.match(blockedView.message, /sandbox_cart_fee_consent_required/);
    assert.equal(f.posts.length, 0); assert.equal(f.writes, 0);
    await assert.rejects(f.service.pay(d.id, { token: token(d), requestId: randomUUID() }), { code: 'sandbox_cart_fee_consent_required' });
    let a = await f.attempt(d.id); assert.equal(a.pay_started_at, null); assert.equal(await f.fees.get(a), null);
    assert.equal((await f.summary()).pendingCheckoutId, null); assert.equal(f.posts.length, 0);
    await f.pool.query('INSERT INTO mulch_app_consents(id,store_id,user_id,policy_version) VALUES($1,$2,$3,$4)', [randomUUID(), f.row.id, f.row.owner_id, POLICY_VERSION]);
    const restoredView = await f.service.view(d.id, token(d));
    assert.equal(restoredView.paymentPreparationStarted, false);
    assert.doesNotMatch(restoredView.message, /sandbox_cart_fee_consent_required/);
    f.evidenceReady = false;
    await assert.rejects(f.service.pay(d.id, { token: token(d), requestId: randomUUID() }), { code: 'sandbox_merchant_test_not_ready' });
    a = await f.attempt(d.id); assert.equal(a.pay_started_at, null); assert.equal(await f.fees.get(a), null);
    await assert.rejects(f.pool.query('UPDATE mulch_sandbox_merchant_accounts SET account_id=$2 WHERE store_id=$1', [f.row.id, 'biz_foreignChild']), { code: '23514' });
    await assert.rejects(f.fees.reserve(a, nativeQuote(cart()), { store_id: randomUUID(), owner_id: a.owner_id, account_id: a.account_id, parent_account_id: ROOT },
      { requestId: randomUUID() }), { code: 'sandbox_cart_fee_binding_conflict' });
    for (const account of [ROOT, PRODUCTION]) {
      await assert.rejects(f.fees.reserve({ ...a, account_id: account }, nativeQuote(cart()),
        { store_id: a.store_id, owner_id: a.owner_id, account_id: account, parent_account_id: ROOT }, { requestId: randomUUID() }),
      { code: 'sandbox_cart_fee_binding_conflict' });
    }
    assert.equal(f.posts.length, 0); assert.equal(f.writes, 0); await f.productionEmpty();
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash, createCipheriv } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createSandboxCartFees } from '../src/sandbox-cart-fees.js';
import { Models } from '../src/models.js';
import { POLICY_VERSION } from '../src/fees.js';
import { SANDBOX_CART_TEST_DESTINATION } from '../src/sandbox-cart-shopify.js';

const ROOT = 'biz_ErfFBxmtTYn871';
const PRODUCTION = 'biz_9mMz04b8KEJcd7';
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const hash = value => createHash('sha256').update(value).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const major = cents => `${BigInt(cents) / 100n}.${(BigInt(cents) % 100n).toString().padStart(2,'0')}`;
function nativeQuote({ subtotal = '10.00', shipping = '0.00', tax = '0.00', inclusive = false, original = subtotal, shippingOriginal = shipping } = {}) {
  const cents = amount => BigInt(amount.replace('.', ''));
  const total = major(cents(subtotal) + cents(shipping) + (inclusive ? 0n : cents(tax)));
  const discount = major(cents(original) - cents(subtotal) + cents(shippingOriginal) - cents(shipping));
  return { version: 1, currencyCode: 'USD', ready: true, taxesIncluded: inclusive, subtotal, shipping, tax, total, totalDiscounts: discount,
    lines: [{ variantId: 'gid://shopify/ProductVariant/1001', productId: 'gid://shopify/Product/101', title: 'Offline TEST fixture', quantity: 1,
      originalUnitPrice: original, discountedTotal: subtotal, requiresShipping: shipping !== '0.00', taxable: tax !== '0.00', taxLines: [] }],
    shippingLine: shipping === '0.00' ? null : { handle: 'offline-fictional-rate', title: 'Offline TEST shipping', originalPrice: shippingOriginal, discountedPrice: shipping, taxLines: [] },
    shippingOptions: shipping === '0.00' ? [] : [{ handle: 'offline-fictional-rate',title: 'Offline TEST shipping',price: shippingOriginal }],
    taxLines: tax === '0.00' ? [] : [{ title: 'Offline TEST tax',rate: '0.1',price: tax,channelLiable: false }],
    discountCodes: discount === '0.00' ? [] : ['FIXTURE'], destination: shipping === '0.00' ? null : { ...SANDBOX_CART_TEST_DESTINATION },
    _native: { offline: true, privateMapping: 'never-copy-into-fee-ledger' } };
}
const minimal = () => ({ id: randomUUID(), store_id: randomUUID(), owner_id: randomUUID(), account_id: 'biz_offlineChild',
  quote_id: randomUUID(), quote_hash: hash(JSON.stringify(nativeQuote())), payment_flow: 'merchant-v1' });
const bindingFor = a => ({ store_id: a.store_id, owner_id: a.owner_id, account_id: a.account_id, parent_account_id: ROOT });

test('default-off/old flow, root, production, changed quote and foreign binding fail before any dependencies', async () => {
  const forbidden = new Proxy({}, { get() { throw new Error('DB/provider access forbidden'); } });
  const service = createSandboxCartFees({ pool: forbidden, models: forbidden });
  assert.deepEqual(Object.keys(service).sort(), ['capture','get','reserve','review','summary']);
  const a = minimal(), q = nativeQuote();
  for (const [attempt, binding] of [[a,undefined], [{ ...a,payment_flow: 'parent-v1' },bindingFor(a)],
    [{ ...a,payment_flow: undefined },bindingFor(a)], [{ ...a,account_id: ROOT },{ ...bindingFor(a),account_id: ROOT }],
    [{ ...a,account_id: PRODUCTION },{ ...bindingFor(a),account_id: PRODUCTION }],
    [a,{ ...bindingFor(a),account_id: 'biz_foreignChild' }], [a,{ ...bindingFor(a),owner_id: randomUUID() }],
    [a,{ ...bindingFor(a),store_id: randomUUID() }], [a,{ ...bindingFor(a),parent_account_id: 'biz_foreignRoot' }],
    [{ ...a,policy_version: 'old-policy' },bindingFor(a)]]) {
    await assert.rejects(service.reserve(attempt,q,binding), { code: 'sandbox_cart_fee_binding_conflict', status: 409 });
  }
  await assert.rejects(createSandboxCartFees().reserve(a,q,bindingFor(a)), { code: 'sandbox_cart_fees_unconfigured' });
  const quoteGuard = createSandboxCartFees({ pool: forbidden,models: { storeRow() { throw new Error('Lease must not be accessed for bad quote'); } } });
  await assert.rejects(quoteGuard.reserve(a,{ ...q,total: '11.00' },bindingFor(a)),{ code: 'sandbox_cart_fee_binding_conflict' });
  const noLedger = createSandboxCartFees({ pool: { query: async () => ({ rows: [] }) } });
  assert.equal(await noLedger.get({ ...a,account_id: ROOT,payment_flow: 'parent-v1' }),null);
  assert.equal(await noLedger.get({ ...a,account_id: PRODUCTION,payment_flow: 'parent-v1' }),null);
});

test('isolated PostgreSQL fake-money ledger: no HTTP, no listeners, no provider/account assertions', { skip: !enabled }, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1','Only the expressly authorized localhost PG fixture is allowed.');
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE,'yes');
  const { Pool } = await import('pg');
  const schema = `cart_fees_fixture_${randomUUID().replaceAll('-','')}`;
  const pool = new Pool({ connectionString: url.href,max: 12,options: `-c search_path=${schema}` });
  const owner = randomUUID();
  const models = new Models(pool,{});
  const service = createSandboxCartFees({ pool,models });
  let storeNumber = 0;
  const getCart = async id => (await pool.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE id=$1',[id])).rows[0];
  const feeStore = async id => (await pool.query('SELECT * FROM mulch_sandbox_cart_fee_stores WHERE store_id=$1',[id])).rows[0];
  async function newStore({ consent = true, lifetime = null, earned = 280 } = {}) {
    const id = randomUUID(), entitlement = randomUUID(), account = `biz_offlineChild${id.replaceAll('-','')}`;
    storeNumber++;
    const row = { id,owner_id: owner,shop_domain: `offline-fee-${storeNumber}.myshopify.com` };
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline fake-money fee fixture',$3,'US')", [id,owner,row.shop_domain]);
    await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,
      payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
      VALUES($1,$2,$3,'mber_offline','user_offline','biz_offlineSubscription','plan_offline',$4,'premium','active',true,$5,now()+interval '1 day',now(),now()+interval '60 seconds')`,
    [entitlement,owner,`mem_${id}`,`pay_membership${id.replaceAll('-','')}`,id]);
    if (consent) await pool.query('INSERT INTO mulch_app_consents(id,store_id,user_id,policy_version) VALUES($1,$2,$3,$4)', [randomUUID(),id,owner,POLICY_VERSION]);
    // Database-only identity fixture, not real native evidence or production business proof.
    const create = { email: 'main@mulchcheckout.com',title: `Mulch ${id.slice(0,8)}`,country: 'us',external_id: `mulch-store:${id}`,
      metadata: { mulch_store_id: id },send_customer_emails: false };
    await pool.query(`INSERT INTO mulch_sandbox_merchant_accounts(store_id,owner_id,parent_account_id,external_id,email,country,shop_domain,shop_id,
      account_id,state,create_request,idempotency_key,evidence,last_checked_at) VALUES($1,$2,$3,$4,'main@mulchcheckout.com','us',
      'mulch-integration-test.myshopify.com','gid://shopify/Shop/84411351291',$5,'bound',$6::jsonb,$7,$8::jsonb,clock_timestamp())`,
    [id,owner,ROOT,create.external_id,account,JSON.stringify(create),`mulch-sandbox-merchant-v1:${id}`,JSON.stringify({ version: 1,card_capability: 'active',card_test_eligible: true,
      account_country_matches: true,native_shop_id: 'gid://shopify/Shop/84411351291',native_shop_domain: row.shop_domain,verification_approved: false,offline_fixture_only: true })]);
    const binding = { store_id: id,owner_id: owner,account_id: account,parent_account_id: ROOT,state: 'bound',evidence: { verification_approved: false } };
    if (lifetime !== null) await pool.query('INSERT INTO mulch_sandbox_cart_fee_stores(store_id,owner_id,account_id,parent_account_id,lifetime_minor,earned_bp) VALUES($1,$2,$3,$4,$5,$6)',
      [id,owner,account,ROOT,lifetime,earned]);
    return { row,binding,entitlement };
  }
  async function newCart(context, q = nativeQuote(), { flow = 'merchant-v1', account = context.binding.account_id, expires = Date.now()+600000 } = {}) {
    const id = randomUUID(),quoteId = randomUUID(),serialized = JSON.stringify(q),iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',Buffer.alloc(32,19),iv);
    cipher.setAAD(Buffer.from(`mulch-sandbox-cart:v1:${context.row.shop_domain}:${context.row.id}:${quoteId}:quote`));
    const bytes = Buffer.concat([cipher.update(serialized,'utf8'),cipher.final()]);
    const ciphertext = ['v1',iv.toString('base64'),cipher.getAuthTag().toString('base64'),bytes.toString('base64')].join('.');
    await pool.query("INSERT INTO mulch_sandbox_cart_quotes(id,store_id,owner_id,quote_ciphertext,quote_hash,created_at,expires_at) VALUES($1,$2,$3,$4,$5,now()-interval '20 minutes',$6)",
      [quoteId,context.row.id,owner,ciphertext,hash(serialized),new Date(expires).toISOString()]);
    await pool.query(`INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,quote_id,quote_hash,buyer_token_hash,buyer_expires_at,account_id,payment_flow)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '2 hours',$9,$10)`,
    [id,context.row.id,owner,randomUUID(),hash(`request:${id}`),quoteId,hash(serialized),hash(`buyer:${id}`),account,flow]);
    return { a: await getCart(id),q };
  }
  async function pay(a,q) {
    const paymentId = `pay_${a.id.replaceAll('-','')}`;
    if (a.pay_started_at) await pool.query("UPDATE mulch_sandbox_cart_checkouts SET payment_id=$2,state='payment_received' WHERE id=$1",[a.id,paymentId]);
    else await pool.query("UPDATE mulch_sandbox_cart_checkouts SET payment_id=$2,pay_request_id=$3,pay_started_at=clock_timestamp()-interval '60 seconds',state='payment_received' WHERE id=$1",[a.id,paymentId,randomUUID()]);
    return { a: await getCart(a.id),proof: { id: paymentId,amount: q.total,currencyCode: 'USD',paidAt: new Date(Date.now()-1000).toISOString(),environment: 'sandbox' } };
  }
  const collected = fee => ({ amountMinor: fee.fee_minor,collectedAt: new Date(Date.now()-100).toISOString() });
  const reserve = (context,cart,svc = service) => svc.reserve(cart.a,cart.q,context.binding);
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const relative of ['../migrations/000_auth.sql','../migrations/001_entitlements.sql','../../fee-service/migrations/001_fee_ledger.sql',
      '../migrations/002_app.sql','../migrations/003_shopify.sql','../migrations/004_sandbox_customer_checkout.sql','../migrations/005_sandbox_cart_checkout.sql','../migrations/006_sandbox_merchant_onboarding.sql']) {
      await pool.query(await readFile(new URL(relative,import.meta.url),'utf8'));
    }
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Offline fee fixture','email',now())", [owner]);
    // Pre-migration row proves legacy carts gain only the parent-v1 default, never merchant replay.
    const legacyContext = await newStore(),legacyId = randomUUID();
    await pool.query(`INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,buyer_token_hash,buyer_expires_at,account_id)
      VALUES($1,$2,$3,$4,$5,$6,now()+interval '2 hours',$7)`,
    [legacyId,legacyContext.row.id,owner,randomUUID(),hash('legacy'),hash('legacy-buyer'),ROOT]);
    const legacyBefore = await getCart(legacyId);
    const migration = await readFile(new URL('../migrations/007_sandbox_cart_fees.sql',import.meta.url),'utf8');
    await pool.query(migration); await pool.query(migration); // Additive and re-runnable.

    await t.test('legacy default and flow immutability preserve old bindings and redaction', async () => {
      const legacyAfter = await getCart(legacyId);
      const { payment_flow,...oldFields } = legacyAfter;
      assert.equal(payment_flow,'parent-v1'); assert.deepEqual(oldFields,legacyBefore);
      assert.equal(await service.get(legacyAfter),null);
      await assert.rejects(pool.query("UPDATE mulch_sandbox_cart_checkouts SET payment_flow='merchant-v1' WHERE id=$1",[legacyId]),{ code: '23514' });
      await pool.query('UPDATE mulch_sandbox_cart_checkouts SET redacted_at=clock_timestamp(),cart_input_ciphertext=NULL,purchase_url=NULL WHERE id=$1',[legacyId]);
      assert.equal((await getCart(legacyId)).payment_flow,'parent-v1');
      const c = await newCart(legacyContext,nativeQuote(),{ flow: 'parent-v1' });
      await assert.rejects(reserve(legacyContext,c),{ code: 'sandbox_cart_fee_binding_conflict' });
      assert.equal(await feeStore(legacyContext.row.id),undefined);
    });

    await t.test('optional requestId atomically commits the fee/slot/creating marker and preserves the first key after expiry', async () => {
      const context = await newStore(),c = await newCart(context,nativeQuote(),{ expires: Date.now()+750 }),requestId = randomUUID();
      const fee = await service.reserve(c.a,c.q,context.binding,{ requestId });
      const marked = await getCart(c.a.id);
      assert.equal(marked.state,'creating');assert.equal(marked.pay_request_id,requestId);assert.ok(marked.pay_started_at);
      assert.equal((await feeStore(context.row.id)).pending_checkout_id,c.a.id);assert.equal(fee.ready,false);
      assert.deepEqual(await service.reserve(marked,c.q,context.binding,{ requestId: randomUUID() }),fee);
      await wait(850);
      const restarted = createSandboxCartFees({ pool,models });
      await pool.query("UPDATE mulch_sandbox_merchant_accounts SET last_checked_at=clock_timestamp()-interval '6 minutes',evidence=evidence || '{\"card_test_eligible\":false}'::jsonb WHERE store_id=$1",[context.row.id]);
      assert.deepEqual(await restarted.reserve(marked,c.q,context.binding,{ requestId: randomUUID() }),fee);
      const after = await getCart(c.a.id);assert.equal(after.pay_request_id,requestId);assert.deepEqual(after.pay_started_at,marked.pay_started_at);
      assert.equal(after.quote_hash,c.a.quote_hash);assert.equal(after.account_id,c.a.account_id);
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_checkouts SET quote_hash=$2 WHERE id=$1',[c.a.id,'a'.repeat(64)]),{ code: '23514' });
      await assert.rejects(service.reserve(marked,c.q,context.binding,{ requestId,extra: true }),{ code: 'sandbox_cart_fee_options_invalid' });
    });

    await t.test('locked current merchant evidence rejects invalidated or stale handoffs before the first native marker', async () => {
      for (const change of [{ card_test_eligible: false },{ account_country_matches: false },{ version: 2 },
        { native_shop_id: 'gid://shopify/Shop/123' },{ native_shop_domain: 'foreign.myshopify.com' },'stale','future']) {
        const context = await newStore(),c = await newCart(context);
        if (typeof change === 'string') await pool.query(`UPDATE mulch_sandbox_merchant_accounts SET last_checked_at=clock_timestamp() ${change === 'stale' ? '-' : '+'} interval '${change === 'stale' ? '6 minutes' : '1 minute'}' WHERE store_id=$1`,[context.row.id]);
        else await pool.query('UPDATE mulch_sandbox_merchant_accounts SET evidence=evidence || $2::jsonb WHERE store_id=$1',[context.row.id,JSON.stringify(change)]);
        await assert.rejects(service.reserve(c.a,c.q,context.binding,{ requestId: randomUUID() }),{ code: 'sandbox_merchant_test_not_ready' });
        assert.equal(await service.get(c.a),null);assert.equal(await feeStore(context.row.id),undefined);
        const after = await getCart(c.a.id);assert.equal(after.state,'draft');assert.equal(after.pay_started_at,null);assert.equal(after.pay_request_id,null);
      }
    });

    await t.test('card evidence aging during fee publication rolls back fee, slot and first marker', async () => {
      const context = await newStore(),c = await newCart(context);let checks = 0;
      await pool.query("UPDATE mulch_sandbox_merchant_accounts SET last_checked_at=clock_timestamp()-interval '299 seconds' WHERE store_id=$1",[context.row.id]);
      const delayed = { storeRow: async (...args) => { const row = await models.storeRow(...args);if (++checks === 3) await wait(1200);return row; } };
      await assert.rejects(createSandboxCartFees({ pool,models: delayed }).reserve(c.a,c.q,context.binding,{ requestId: randomUUID() }),{ code: 'sandbox_merchant_test_not_ready' });
      assert.equal(await service.get(c.a),null);assert.equal(await feeStore(context.row.id),undefined);
      const after = await getCart(c.a.id);assert.equal(after.state,'draft');assert.equal(after.pay_started_at,null);assert.equal(after.pay_request_id,null);
    });

    await t.test('late quote/lease expiry rolls back the optional cart marker, fee row and exclusive slot together', async () => {
      for (const failure of ['lease','quote']) {
        const context = await newStore(),c = await newCart(context,nativeQuote(),{ expires: Date.now()+750 });let checks = 0;
        const delayed = { storeRow: async (...args) => {
          const row = await models.storeRow(...args);checks++;
          if (checks === 3 && failure === 'lease') await args[2].query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[context.entitlement]);
          if (checks === 3 && failure === 'quote') await wait(850);
          return row;
        } };
        const failing = createSandboxCartFees({ pool,models: delayed });
        await assert.rejects(failing.reserve(c.a,c.q,context.binding,{ requestId: randomUUID() }),
          { code: failure === 'lease' ? 'sandbox_cart_fee_lease_expired' : 'sandbox_cart_fee_quote_expired' });
        assert.equal(await service.get(c.a),null);assert.equal(await feeStore(context.row.id),undefined);
        const after = await getCart(c.a.id);assert.equal(after.state,'draft');assert.equal(after.pay_request_id,null);assert.equal(after.pay_started_at,null);
      }
    });

    await t.test('exact positive fees use shipping/tax-inclusive discounted total, not subtotal or pretax original', async () => {
      for (const [q,gross,tax,expected] of [
        [nativeQuote(),'1000','0','28'],
        [nativeQuote({ subtotal: '0.50' }),'50','0','1'],
        [nativeQuote({ subtotal: '8.00',original: '10.00',shipping: '1.00',shippingOriginal: '2.00',tax: '1.00' }),'1000','100','28'],
        [nativeQuote({ subtotal: '9.00',shipping: '1.00',tax: '0.80',inclusive: true }),'1000','80','28']]) {
        const context = await newStore(),c = await newCart(context,q),fee = await reserve(context,c);
        assert.equal(fee.gross_minor,gross);assert.equal(fee.tax_minor,tax);assert.equal(fee.fee_minor,expected);assert.equal(fee.basis_points,280);
        assert.equal(fee.policy_version,POLICY_VERSION);assert.equal(fee.ready,false);assert.equal(fee.environment,'sandbox');
        assert.equal(fee.productionRevenue,false);assert.equal(JSON.stringify(fee).includes('privateMapping'),false);
        assert.equal((await feeStore(context.row.id)).pending_checkout_id,c.a.id);
      }
    });

    await t.test('$50k/$250k crossers charge the lower rate on the whole payment; earned tiers never increase', async () => {
      for (const [before,gross,earned,bp,feeMinor] of [
        ['4999000','1000',280,150,'15'],['24999000','1000',150,50,'5'],
        ['4990000','50000',280,150,'750'],['24990000','50000',280,50,'250'],
        ['1000','1000',150,150,'15'],['1000','1000',50,50,'5']]) {
        const context = await newStore({ lifetime: before,earned }),c = await newCart(context,nativeQuote({ subtotal: major(gross) })),fee = await reserve(context,c);
        assert.equal(fee.lifetime_before_minor,before);assert.equal(fee.gross_minor,gross);assert.equal(fee.fee_minor,feeMinor);assert.equal(fee.basis_points,bp);
        const receipt = await pay(c.a,c.q);const settled = await service.capture(receipt.a,receipt.proof,collected(fee));
        assert.equal(settled.ready,true);const s = await feeStore(context.row.id);
        assert.equal(s.lifetime_minor,(BigInt(before)+BigInt(gross)).toString());assert.equal(s.earned_bp,Math.min(earned,bp));
      }
    });

    await t.test('foreign binding, changed frozen quote/account/policy, malformed tax/discount and bounds cannot publish', async () => {
      const context = await newStore(),c = await newCart(context);
      for (const change of [{ account_id: 'biz_foreign' },{ owner_id: randomUUID() },{ store_id: randomUUID() },{ parent_account_id: PRODUCTION }]) {
        await assert.rejects(service.reserve(c.a,c.q,{ ...context.binding,...change }),{ code: 'sandbox_cart_fee_binding_conflict' });
      }
      await assert.rejects(service.reserve(c.a,{ ...c.q,total: '11.00' },context.binding),{ code: 'sandbox_cart_fee_binding_conflict' });
      for (const q of [{ ...nativeQuote(),currencyCode: 'EUR' },{ ...nativeQuote(),ready: false },{ ...nativeQuote(),tax: '01.00' },
        { ...nativeQuote(),totalDiscounts: '1.00' },{ ...nativeQuote(),total: '11.00' },nativeQuote({ subtotal: '0.49' }),nativeQuote({ subtotal: '500.01' }),
        nativeQuote({ subtotal: '1.00',tax: '2.00',inclusive: true })]) {
        const bad = await newCart(context,q);await assert.rejects(reserve(context,bad),{ code: 'sandbox_cart_fee_quote_invalid' });
      }
      assert.equal(await feeStore(context.row.id),undefined);
      const first = await reserve(context,c);const restart = createSandboxCartFees({ pool,models });
      assert.deepEqual(await reserve(context,c,restart),first);
      for (const changed of [{ ...c.a,account_id: 'biz_other' },{ ...c.a,quote_hash: 'a'.repeat(64) },{ ...c.a,owner_id: randomUUID() },{ ...c.a,policy_version: 'changed' }]) {
        await assert.rejects(restart.get(changed),{ code: 'sandbox_cart_fee_binding_conflict' });
      }
      const q2 = nativeQuote({ subtotal: '11.00' }),a2 = { ...c.a,quote_hash: hash(JSON.stringify(q2)) };
      await assert.rejects(restart.reserve(a2,q2,context.binding),{ code: 'sandbox_cart_fee_binding_conflict' });
      assert.deepEqual(await service.get(c.a),first);
    });

    await t.test('expired leases, missing consent and expiry during publication roll back before any parent POST', async () => {
      const expired = await newStore(),c = await newCart(expired);
      await pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[expired.entitlement]);
      await assert.rejects(reserve(expired,c),{ code: 'not_found' });assert.equal(await feeStore(expired.row.id),undefined);
      const unconsented = await newStore({ consent: false }),uc = await newCart(unconsented);
      await assert.rejects(reserve(unconsented,uc),{ code: 'sandbox_cart_fee_consent_required' });assert.equal(await feeStore(unconsented.row.id),undefined);
      const race = await newStore(),rc = await newCart(race);let checks = 0;
      const racingModels = { storeRow: async (...args) => {
        const row = await models.storeRow(...args);checks++;
        if (checks === 2) await args[2].query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[race.entitlement]);
        return row;
      } };
      await assert.rejects(reserve(race,rc,createSandboxCartFees({ pool,models: racingModels })),{ code: 'sandbox_cart_fee_lease_expired' });
      assert.equal(await feeStore(race.row.id),undefined);assert.equal(await service.get(rc.a),null);
      assert.equal((await getCart(rc.a.id)).state,'draft');assert.equal((await getCart(rc.a.id)).pay_started_at,null);
      const expiredQuote = await newStore(),ec = await newCart(expiredQuote,nativeQuote(),{ expires: Date.now()-1000 });
      await assert.rejects(reserve(expiredQuote,ec),{ code: 'sandbox_cart_fee_quote_expired' });assert.equal(await feeStore(expiredQuote.row.id),undefined);
    });

    await t.test('concurrent reservation has one exclusive pending slot; restart/expiry never release it or recalculate', async () => {
      const context = await newStore(),a = await newCart(context),b = await newCart(context);
      const results = await Promise.allSettled([reserve(context,a),reserve(context,b)]);
      assert.equal(results.filter(x => x.status === 'fulfilled').length,1);
      assert.equal(results.find(x => x.status === 'rejected').reason.code,'sandbox_cart_fee_pending');
      const winner = results[0].status === 'fulfilled' ? a : b,loser = winner === a ? b : a;
      const fee = await service.get(winner.a);assert.equal((await feeStore(context.row.id)).pending_checkout_id,winner.a.id);
      assert.equal(await service.get(loser.a),null);assert.deepEqual(await reserve(context,winner,createSandboxCartFees({ pool,models })),fee);
      await service.review(winner.a,'provider_outcome_unknown');assert.equal((await feeStore(context.row.id)).pending_checkout_id,winner.a.id);
      const short = await newStore(),sc = await newCart(short,nativeQuote(),{ expires: Date.now()+750 });const sf = await reserve(short,sc);
      await wait(850);assert.deepEqual(await reserve(short,sc,createSandboxCartFees({ pool,models })),sf);
      const afterExpiry = await newCart(short);await assert.rejects(reserve(short,afterExpiry),{ code: 'sandbox_cart_fee_pending' });
    });

    await t.test('captured but uncollected/mismatched fees count once and hold pending; exact collection releases once', async () => {
      const context = await newStore({ lifetime: '4999000' }),c = await newCart(context),fee = await reserve(context,c),receipt = await pay(c.a,c.q);
      const pending = await service.capture(receipt.a,receipt.proof,null);assert.equal(pending.ready,false);assert.equal(pending.actual_fee_minor,null);
      assert.equal((await feeStore(context.row.id)).lifetime_minor,'5000000');assert.equal((await feeStore(context.row.id)).earned_bp,150);
      const countedAt = pending.counted_at;await service.capture(receipt.a,receipt.proof,null);
      const mismatched = await service.capture(receipt.a,receipt.proof,{ amountMinor: '14',collectedAt: new Date(Date.now()-100).toISOString() });
      assert.equal(mismatched.issue_code,'fee_mismatch');assert.equal(mismatched.ready,false);assert.equal(mismatched.counted_at,countedAt);
      assert.equal((await feeStore(context.row.id)).pending_checkout_id,c.a.id);
      const other = await newCart(context);await assert.rejects(reserve(context,other),{ code: 'sandbox_cart_fee_pending' });
      const actual = collected(fee),settled = await service.capture(receipt.a,receipt.proof,actual);
      assert.equal(settled.ready,true);assert.equal(settled.issue_code,null);assert.equal(settled.counted_at,countedAt);
      assert.equal((await feeStore(context.row.id)).pending_checkout_id,null);
      assert.deepEqual(await service.capture(receipt.a,receipt.proof,actual),settled);
      assert.deepEqual(await service.capture(receipt.a,receipt.proof,null),settled);
      assert.equal((await feeStore(context.row.id)).lifetime_minor,'5000000');
      await assert.rejects(service.capture(receipt.a,receipt.proof,{ ...actual,amountMinor: '16' }),{ code: 'sandbox_cart_fee_receipt_conflict' });
      const next = await reserve(context,other);assert.equal(next.basis_points,150);assert.equal(next.lifetime_before_minor,'5000000');
      // Replaying an already-settled receipt must not clear a DIFFERENT newer pending checkout.
      assert.deepEqual(await service.capture(receipt.a,receipt.proof,actual),settled);
      assert.equal((await feeStore(context.row.id)).pending_checkout_id,other.a.id);
      assert.equal((await getCart(c.a.id)).state,'payment_received');assert.equal((await getCart(c.a.id)).order_id,null);
    });

    await t.test('bad normalized receipts are rejected and duplicate payments cannot cross checkout/store bindings', async () => {
      const context = await newStore(),c = await newCart(context),fee = await reserve(context,c),receipt = await pay(c.a,c.q);
      for (const proof of [{ ...receipt.proof,id: 'pay_other' },{ ...receipt.proof,amount: '9.99' },{ ...receipt.proof,amount: '10' },
        { ...receipt.proof,currencyCode: 'EUR' },{ ...receipt.proof,environment: 'production' },{ ...receipt.proof,paidAt: 'not-a-date' },
        { ...receipt.proof,paidAt: '2026-02-31T12:00:00.000Z' },
        { ...receipt.proof,paidAt: new Date(Date.now()+600000).toISOString() },{ ...receipt.proof,paidAt: new Date(Date.now()-120000).toISOString() }]) {
        await assert.rejects(service.capture(receipt.a,proof,null));
      }
      for (const actual of [{ amountMinor: '01',collectedAt: new Date().toISOString() },{ amountMinor: '28',collectedAt: 'invalid' },
        { amountMinor: '28',collectedAt: new Date().toISOString(),clientAccepted: true },'28']) await assert.rejects(service.capture(receipt.a,receipt.proof,actual));
      assert.equal((await feeStore(context.row.id)).lifetime_minor,'0');
      const settled = await service.capture(receipt.a,receipt.proof,collected(fee));assert.equal(settled.ready,true);
      const secondContext = await newStore(),second = await newCart(secondContext),secondFee = await reserve(secondContext,second),secondReceipt = await pay(second.a,second.q);
      await assert.rejects(service.capture({ ...secondReceipt.a,payment_id: receipt.proof.id },receipt.proof,collected(secondFee)),{ code: 'sandbox_cart_fee_receipt_invalid' });
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_fees SET payment_id=$2,paid_at=clock_timestamp(),counted_at=clock_timestamp() WHERE checkout_id=$1',[second.a.id,receipt.proof.id]),{ code: '23505' });
      assert.equal((await feeStore(secondContext.row.id)).lifetime_minor,'0');assert.equal((await feeStore(secondContext.row.id)).pending_checkout_id,second.a.id);
      const beforeOther = await feeStore(context.row.id);
      const captures = await Promise.all([service.capture(secondReceipt.a,secondReceipt.proof,null),service.capture(secondReceipt.a,secondReceipt.proof,null)]);
      assert.equal(captures[0].counted_at,captures[1].counted_at);assert.equal((await feeStore(secondContext.row.id)).lifetime_minor,'1000');
      assert.deepEqual(await feeStore(context.row.id),beforeOther);
    });

    await t.test('SQL immutable bindings, fee/payment receipt and monotonic lifetime/earned tier cannot be edited', async () => {
      const context = await newStore(),c = await newCart(context),fee = await reserve(context,c),receipt = await pay(c.a,c.q);
      const settled = await service.capture(receipt.a,receipt.proof,collected(fee));
      for (const [column,value] of [['quote_hash','f'.repeat(64)],['quote_id',randomUUID()],['account_id','biz_other'],['owner_id',randomUUID()],
        ['gross_minor','2000'],['tax_minor','1'],['fee_minor','29'],['basis_points',150],['lifetime_before_minor','1'],['policy_version','changed'],
        ['payment_id','pay_rekey'],['paid_at',new Date(Date.now()-5000).toISOString()],['counted_at',new Date(Date.now()-5000).toISOString()],['actual_fee_minor','27']]) {
        await assert.rejects(pool.query(`UPDATE mulch_sandbox_cart_fees SET ${column}=$2 WHERE checkout_id=$1`,[c.a.id,value]),{ code: '23514' });
      }
      await assert.rejects(pool.query("UPDATE mulch_sandbox_cart_fee_stores SET account_id='biz_other' WHERE store_id=$1",[context.row.id]),{ code: '23514' });
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_fee_stores SET lifetime_minor=999 WHERE store_id=$1',[context.row.id]),{ code: '23514' });
      await pool.query('UPDATE mulch_sandbox_cart_fee_stores SET earned_bp=150 WHERE store_id=$1',[context.row.id]);
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_fee_stores SET earned_bp=280 WHERE store_id=$1',[context.row.id]),{ code: '23514' });
      await assert.rejects(pool.query("UPDATE mulch_sandbox_cart_checkouts SET payment_flow='parent-v1' WHERE id=$1",[c.a.id]),{ code: '23514' });
      assert.deepEqual(await service.get(receipt.a),settled);
      // Reserved cumulative refund field only: no refund service or invented fee reversal policy.
      await pool.query('UPDATE mulch_sandbox_cart_fees SET refunded_minor=gross_minor WHERE checkout_id=$1',[c.a.id]);
      assert.equal((await feeStore(context.row.id)).lifetime_minor,'1000');assert.equal((await feeStore(context.row.id)).earned_bp,150);
      await assert.rejects(pool.query('UPDATE mulch_sandbox_cart_fees SET refunded_minor=0 WHERE checkout_id=$1',[c.a.id]),{ code: '23514' });
    });

    await t.test('summary is explicit isolated fake-money sandbox accounting and production histories remain empty', async () => {
      const context = await newStore(),c = await newCart(context),fee = await reserve(context,c),receipt = await pay(c.a,c.q);
      await service.capture(receipt.a,receipt.proof,collected(fee));
      const summary = await service.summary(context.row);
      assert.equal(summary.environment,'sandbox');assert.equal(summary.moneyMode,'fake');assert.equal(summary.productionRevenue,false);
      assert.match(summary.message,/Not production revenue/);assert.equal(summary.lifetimeGrossMinor,'1000');assert.equal(summary.earnedBasisPoints,280);
      assert.equal(summary.expectedFeeMinor,'28');assert.equal(summary.collectedFeeMinor,'28');assert.equal(summary.capturedCount,1);
      assert.equal(summary.pendingCheckoutId,null);assert.equal(summary.reviewRequired,false);
      const empty = await newStore(),emptySummary = await service.summary(empty.row);assert.equal(emptySummary.lifetimeGrossMinor,'0');
      assert.equal(await feeStore(empty.row.id),undefined); // Read-only summary does not manufacture a store ledger.
      const newPending = await newCart(context);await reserve(context,newPending);await service.review(newPending.a,'provider_outcome_unknown');
      const flagged = await service.summary(context.row);assert.equal(flagged.reviewRequired,true);assert.equal(flagged.pendingCheckoutId,newPending.a.id);
      await assert.rejects(service.review(newPending.a,'private message <secret>'),{ code: 'sandbox_cart_fee_issue_invalid' });
      for (const table of ['mulch_fee_stores','mulch_fee_attempts']) assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n,0);
      assert.equal((await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=7')).rows.length,1);
    });
  } finally {
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); }
  }
});

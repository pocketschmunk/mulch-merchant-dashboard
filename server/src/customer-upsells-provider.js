import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { createCustomerSubscriptionProvider, CUSTOMER_SUBSCRIPTION_SCOPES, CustomerSubscriptionPaymentAdapter } from './customer-subscriptions-provider.js';
import { openOrderSnapshot, verifyCapturedCheckout } from './shopper-order-contract.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { fail, object, uuid } from './security.js';
import { discountedGoodsMinor } from './shopper-offer-pricing.js';

// Reviewed 2026-12-20, no new provider transport:
// https://docs.whop.com/developer/guides/save-payment-methods
// https://docs.whop.com/api-reference/payments/create-payment
// https://docs.whop.com/api-reference/setup-intents/retrieve-setup-intent
// Reuse the parent-verified, independent read-only subscription provider. Never
// create a setup intent, save a card, mutate a native subscription or autocharge.
const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const hash = v => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const sha = v => createHash('sha256').update(v).digest('hex');
const date = v => v instanceof Date ? v.getTime() : Date.parse(v);
const prefix = (v, p) => typeof v === 'string' && new RegExp(`^${p}_[A-Za-z0-9]{1,100}$`).test(v);
const denied = () => fail('customer_saved_method_required', 'A current genuine buyer sign-in and previously consented, verified saved card on this exact store are required. No card was saved or charged.', 403);
const unsupported = () => fail('customer_retention_unsupported', 'Controlled retention requires a server-owned discount quote with matched payment, tax and Shopify totals. Native memberships and terminal cancellations cannot be changed.', 409);
const unavailable = () => fail('customer_upsells_unavailable', 'Customer offer extensions are not installed or configured. No payment or discount was applied.', 503);
const permanent = ['store_id', 'owner_id', 'shop_domain', 'shop_id', 'account_id'];
const binding = row => Object.fromEntries(permanent.map(k => [k, row[k]]));
const sameBinding = (a, b) => permanent.every(k => a?.[k] === b?.[k]);

/** SAME shared aggregate half-up integer discount; never compute native tax here. */
export function customerOfferDiscount(unitPriceMinor, quantity, discountPercent) {
  if (!/^[1-9][0-9]{0,15}$/.test(String(unitPriceMinor)) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20
    || !Number.isInteger(discountPercent) || discountPercent < 0 || discountPercent > 90) unsupported();
  const grossGoods = BigInt(unitPriceMinor) * BigInt(quantity);
  if (grossGoods > BigInt(Number.MAX_SAFE_INTEGER)) unsupported();
  return discountedGoodsMinor(grossGoods.toString(), discountPercent * 100);
}

/** Parent's PRIVATE shared payWithSavedMethod hook uses this concrete adapter.
 * The payload remains the original shared fee adapter's account_id, quote_id,
 * capture, return_url, metadata and shipping_address, substituting ONLY
 * member_id, payment_method_id, off_session:false for confirmation_token.
 * Official create-payment explicitly documents false for buyer-present upsells.
 * All callback proof is server-owned; no public route accepts these identifiers.
 */
export function createCustomerUpsellPaymentAdapter({ provider, env = {}, serverAuthorization } = {}) {
  const credential = serverAuthorization?.credential;
  if (!credential || credential.offSession !== false || !prefix(credential.memberId, 'mber')
    || !prefix(credential.paymentMethodId, 'payt') || typeof serverAuthorization?.verifyBuyer !== 'function') denied();
  let authorizedSubject = null, authorizedAccount = null;
  async function verify() {
    const proof = await serverAuthorization.verifyBuyer();
    if (!proof || !prefix(proof.subject, 'user') || !prefix(proof.accountId, 'biz') || proof.accountId === MERCHANT_WHOP_PARENT
      || proof.memberId !== credential.memberId || proof.paymentMethodId !== credential.paymentMethodId
      || authorizedSubject !== null && proof.subject !== authorizedSubject || authorizedAccount !== null && proof.accountId !== authorizedAccount) denied();
    authorizedSubject = proof.subject; authorizedAccount = proof.accountId;
    return proof;
  }
  const guarded = {
    quote: async (body, key) => { const proof = await verify(); if (body.account_id !== proof.accountId) denied();
      const result = await provider.quote(body,key); await verify(); return result; },
    createPayment: async (body,key) => { const proof = await verify();
      if (body.account_id !== proof.accountId || body.member_id !== proof.memberId || body.payment_method_id !== proof.paymentMethodId
        || body.off_session !== false || 'confirmation_token' in body) denied();
      return provider.createPayment(body,key); },
    payment: async id => { const proof = await verify(), result = await provider.payment(id);
      if (result?.id !== id || result.account_id !== proof.accountId || result.member_id !== proof.memberId || result.user?.id !== proof.subject
        || result.payment_method_id != null && result.payment_method_id !== proof.paymentMethodId) denied();
      return result; },
    applicationFee: async id => provider.applicationFee(id)
  };
  const adapter = new CustomerSubscriptionPaymentAdapter({ provider: guarded, env });
  const validate = adapter.validateIntent.bind(adapter);
  adapter.validateIntent = intent => { validate(intent);
    if (hash(intent.credential) !== hash(credential)) denied(); };
  return adapter;
}

export function createCustomerUpsellsProvider({ pool, env = {}, customers, shopperCheckout, provider, subscriptionProvider, models } = {}) {
  const settings = Object.freeze({ ...env }), key = settings.PAYLOAD_ENCRYPTION_KEY;
  const configured = !!pool?.query && !!pool?.connect && typeof models?.storeRow === 'function'
    && typeof customers?.authenticate === 'function' && /^[a-fA-F0-9]{64}$/.test(key || '') && !/^0{64}$/.test(key);
  const native = subscriptionProvider ?? createCustomerSubscriptionProvider({ paymentProvider: provider, env: settings });
  const savedMethodConfigured = configured && native?.configured === true
    && ['setupIntent', 'member', 'permissions', 'guard'].every(k => typeof native[k] === 'function')
    && typeof shopperCheckout?.payWithSavedMethod === 'function';
  let vault;
  const seal = (v, id) => { vault ??= new Vault(key); return vault.seal(v, `mulch-customer-offer-extension:${id}`); };
  const open = row => { vault ??= new Vault(key); return vault.open(row.proof_ciphertext, `mulch-customer-offer-extension:${row.id}`); };
  const first = async (sql, args = [], client = pool) => (await client.query(sql, args)).rows[0] ?? null;
  const token = id => createHmac('sha256', Buffer.from(key, 'hex')).update(`mulch-controlled-retention:${id}`).digest('base64url');
  async function ready(client = pool) {
    if (!configured) return false;
    try {
      const found = await first(`SELECT to_regclass('mulch_customer_offer_cancellation_intents') AS intents,
        to_regclass('mulch_customer_offer_retention_discounts') AS discounts,
        EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=22) AS installed`, [], client);
      return !!found?.intents && !!found?.discounts && found.installed === true;
    } catch { return false; }
  }
  async function buyer(req, row) {
    if (!req || !configured) denied();
    let principal;
    try { principal = await customers.authenticate(req, { storeId: row.store_id, accountId: row.account_id }); } catch { denied(); }
    if (principal?.provider !== 'whop' || !prefix(principal.subject, 'user') || principal.accountId !== row.account_id
      || !Number.isFinite(date(principal.expiresAt)) || date(principal.expiresAt) <= Date.now()) denied();
    return principal;
  }
  async function customerSession(req, row, expectedSubject) {
    const principal = await buyer(req, row);
    if (expectedSubject && principal.subject !== expectedSubject || typeof customers?.portalSession !== 'function') denied();
    const session = await customers.portalSession(req, { storeId: row.store_id });
    if (session?.authenticated !== true || !/^[A-Za-z0-9_-]{43}$/.test(session.csrfToken || '')
      || !Number.isFinite(date(session.expiresAt)) || date(session.expiresAt) <= Date.now()) denied();
    return { authenticated: true, csrfToken: session.csrfToken, expiresAt: session.expiresAt };
  }
  async function nativeMethod(proof) {
    native.guard();
    const deadline = Math.min(date(proof.expiresAt), Date.now() + 15000);
    const access = await native.permissions(proof.account_id, CUSTOMER_SUBSCRIPTION_SCOPES, deadline);
    if (!Array.isArray(access?.data) || CUSTOMER_SUBSCRIPTION_SCOPES.some(action => access.data.filter(p => p.action === action && p.granted === true).length !== 1)) denied();
    const setup = await native.setupIntent(proof.setupIntentId, deadline), member = await native.member(proof.memberId, deadline);
    if (setup?.id !== proof.setupIntentId || setup.account_id !== proof.account_id || setup.status !== 'succeeded'
      || setup.user?.id !== proof.subject || setup.member_id !== proof.memberId || setup.payment_method_id !== proof.paymentMethodId
      || setup.payment_method_type !== 'card' || member?.id !== proof.memberId || member.account_id !== proof.account_id
      || member.user?.id !== proof.subject || member.status !== 'joined') denied();
  }
  async function authorizeSavedMethod(req, purchase, expected) {
    if (!savedMethodConfigured || !(await ready())) denied();
    const row = purchase.row, principal = await buyer(req, row);
    // A successful original purchase, email match, merchant session or arbitrary
    // native payment_method_id is NEVER saved-method authority. Use durable prior
    // buyer setup consent AND the OAuth scope granted at that save.
    const rows = (await pool.query(`SELECT s.*,a.private_ciphertext AS session_ciphertext,a.subject AS session_subject,
      a.store_id AS session_store_id,a.account_id AS session_account_id
      FROM mulch_customer_setup_intents s JOIN mulch_customer_auth_sessions a ON a.id=s.session_id
      WHERE s.checkout_id=$1 AND s.store_id=$2 AND s.owner_id=$3 AND s.account_id=$4 AND s.subject=$5
      AND s.state='succeeded' AND s.allow_off_session=true AND s.accepted_at IS NOT NULL`,
    [row.id, row.store_id, row.owner_id, row.account_id, principal.subject])).rows;
    if (rows.length !== 1) denied();
    const saved = rows[0];
    if (saved.session_subject !== principal.subject || saved.session_store_id !== row.store_id || saved.session_account_id !== row.account_id
      || !prefix(saved.native_id, 'sint') || !prefix(saved.member_id, 'mber') || !prefix(saved.payment_method_id, 'payt')
      || !Number.isFinite(date(saved.accepted_at)) || date(saved.accepted_at) > Date.now()
      || !/^[a-f0-9]{64}$/.test(saved.terms_hash || '') || !/^[a-f0-9]{64}$/.test(saved.request_hash || '')) denied();
    let session;
    try { vault ??= new Vault(key); session = vault.open(saved.session_ciphertext, `mulch-customer-session:${saved.session_id}`); } catch { denied(); }
    if (!Array.isArray(session.scopes) || !['openid', 'member:payment_methods:use'].every(s => session.scopes.includes(s))) denied();
    const proof = { ...binding({ ...row, shop_domain: purchase.proof.shopDomain }), checkoutId: row.id, subject: principal.subject, setupId: saved.id, setupIntentId: saved.native_id,
      memberId: saved.member_id, paymentMethodId: saved.payment_method_id, termsHash: saved.terms_hash, requestHash: saved.request_hash,
      acceptedAt: new Date(saved.accepted_at).toISOString(), expiresAt: principal.expiresAt };
    if (expected && hash({ ...proof, expiresAt: null }) !== hash({ ...expected, expiresAt: null })) denied();
    await nativeMethod(proof);
    return proof; // Server-only; stored only inside authenticated ciphertext.
  }
  async function paySavedMethod(id, childToken, proof, verifyBuyer) {
    if (!savedMethodConfigured || typeof verifyBuyer !== 'function') denied();
    await nativeMethod(proof);
    return shopperCheckout.payWithSavedMethod(id, childToken, {
      credential: { memberId: proof.memberId, paymentMethodId: proof.paymentMethodId, offSession: false },
      verifyBuyer: async () => { const current = await verifyBuyer(); await nativeMethod(current);
        if (hash({ ...current, expiresAt: null }) !== hash({ ...proof, expiresAt: null })) denied();
        return { subject: current.subject, memberId: current.memberId, paymentMethodId: current.paymentMethodId, accountId: current.account_id }; }
    });
  }
  async function subscription(id, req, client = pool, lock = false) {
    uuid(id); if (!(await ready(client))) unavailable();
    const row = await first(`SELECT * FROM mulch_customer_subscriptions WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id], client);
    if (!row) unsupported();
    const principal = await buyer(req, row), store = await models.storeRow(row.owner_id, row.store_id, client, lock);
    if (store.id !== row.store_id || store.owner_id !== row.owner_id || store.shop_domain !== row.shop_domain || store.plan !== 'premium'
      || row.customer_subject !== principal.subject || row.provider !== 'whop' || row.environment !== 'production'
      || row.api_date !== API_VERSION_DATE || row.parent_account_id !== MERCHANT_WHOP_PARENT || row.account_id === MERCHANT_WHOP_PARENT
      || row.state !== 'active' || row.canceled_at != null || row.issue != null || !Number.isSafeInteger(row.current_cycle) || row.current_cycle >= 120
      || !Number.isFinite(date(row.next_renewal_at)) || date(row.next_renewal_at) <= Date.now()
      || row.terms?.collectionMode !== 'mulch-controlled-saved-method' || hash(row.terms) !== row.terms_hash
      || row.terms.storeId !== row.store_id || row.terms.initialCheckoutId !== row.initial_checkout_id
      || row.terms.noCatchupCharges !== true || row.terms.failedPaymentRetries !== false || row.terms.cancelFutureRenewals !== true) unsupported();
    const pending = await first(`SELECT id FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND state<>'paid' LIMIT 1`, [id], client);
    if (pending) unsupported();
    const account = await first('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1 AND owner_id=$2', [row.store_id,row.owner_id], client);
    if (!account || !sameBinding(account,row) || account.state !== 'bound' || account.parent_account_id !== MERCHANT_WHOP_PARENT
      || account.external_id !== `mulch-store:${row.store_id}`) unsupported();
    const paid = await first(`SELECT c.*,a.status AS capture_status,a.counted_at,a.actual_fee_minor::text AS actual_fee_minor,
      a.fee_minor::text AS fee_minor,a.refunded_minor::text AS refunded_minor,o.state AS order_state
      FROM mulch_customer_subscription_cycles c JOIN mulch_fee_attempts a ON a.id=c.attempt_id AND a.payment_id=c.payment_id
      AND a.store_id=$2 AND a.command_key='mulch-checkout-' || c.checkout_id::text
      JOIN mulch_shopper_orders o ON o.checkout_id=c.checkout_id AND o.attempt_id=a.id AND o.payment_id=a.payment_id
      WHERE c.subscription_id=$1 AND c.cycle_number=$3`, [id,row.store_id,row.current_cycle], client);
    if (!paid || paid.state !== 'paid' || paid.capture_status !== 'succeeded' || paid.order_state !== 'recorded'
      || !Number.isFinite(date(paid.counted_at)) || date(paid.counted_at)>Date.now() || paid.actual_fee_minor !== paid.fee_minor
      || paid.refunded_minor !== '0') unsupported();
    return { row, principal };
  }
  async function createCancellationIntent(req, id, input) {
    object(input, ['requestId', 'requested'], ['requestId', 'requested']); uuid(input.requestId);
    if (input.requested !== true) unsupported();
    const { row, principal } = await subscription(id, req);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await first('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked', [`mulch-customer-subscription:${id}`], client);
      if (locked?.locked !== true) unsupported();
      const current = await subscription(id, req, client, true);
      if (hash(current.row.terms) !== hash(row.terms) || current.row.current_cycle !== row.current_cycle) unsupported();
      let saved = await first('SELECT * FROM mulch_customer_offer_cancellation_intents WHERE subscription_id=$1 AND cycle_number=$2', [id, row.current_cycle + 1], client);
      if (!saved) {
        const intentId = randomUUID(), expiresAt = new Date(Math.min(Date.now() + 15 * 60000, date(principal.expiresAt), date(row.next_renewal_at))).toISOString();
        const proof = { ...binding(row), subject: principal.subject, subscriptionId: id, termsHash: row.terms_hash,
          cycleNumber: row.current_cycle + 1, nextRenewalAt: new Date(row.next_renewal_at).toISOString() };
        saved = await first(`INSERT INTO mulch_customer_offer_cancellation_intents(id,store_id,owner_id,subscription_id,cycle_number,request_id,
          capability_hash,proof_ciphertext,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [intentId,row.store_id,row.owner_id,id,proof.cycleNumber,input.requestId,sha(token(intentId)),seal(proof,intentId),expiresAt], client);
      }
      const proof = open(saved);
      if (proof.subject !== principal.subject || !sameBinding(proof, row) || date(saved.expires_at) <= Date.now()) unsupported();
      await client.query('COMMIT');
      return { id: saved.id, token: token(saved.id), expiresAt: new Date(saved.expires_at).toISOString(), cancellationPerformed: false,
        message: 'This is an optional retention review intent only. No subscription cancellation, discount, plan change or payment has been performed.' };
    } catch (e) { try { await client.query('ROLLBACK'); } catch {} throw e; } finally { client.release(); }
  }
  async function authorizeIntent(id, bearer, req) {
    uuid(id); if (!(await ready())) unavailable();
    const saved = await first('SELECT * FROM mulch_customer_offer_cancellation_intents WHERE id=$1', [id]);
    if (typeof bearer !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(bearer) || !saved || sha(bearer) !== saved.capability_hash || date(saved.expires_at) <= Date.now()) unsupported();
    const proof = open(saved), { row } = await subscription(proof.subscriptionId, req);
    if (!sameBinding(row, proof) || row.customer_subject !== proof.subject || row.terms_hash !== proof.termsHash
      || row.current_cycle + 1 !== proof.cycleNumber || new Date(row.next_renewal_at).toISOString() !== proof.nextRenewalAt) unsupported();
    return { id, storeId: row.store_id, ownerId: row.owner_id, shopId: row.shop_id, shopDomain: row.shop_domain, accountId: row.account_id,
      subscriptionId: row.id, customerId: proof.subject, status: 'cancellation_requested', expiresAt: new Date(saved.expires_at).toISOString(),
      termsHash: proof.termsHash, cycleNumber: proof.cycleNumber, nextRenewalAt: proof.nextRenewalAt, localControlled: true };
  }
  const capabilities = () => ({ explicitRetentionDiscount: typeof shopperCheckout?.quoteControlledRetention === 'function', singleApplication: true, localControlled: true, nativeMemberships: false });
  async function quoteRetention(proof, { discountPercent }) {
    if (!capabilities().explicitRetentionDiscount) unsupported();
    const quote = await shopperCheckout.quoteControlledRetention(proof.subscriptionId, { intentId: proof.id,
      cycleNumber: proof.cycleNumber, termsHash: proof.termsHash, discountPercent });
    if (!quote || quote.nativeTotalsMatched !== true || quote.shopifyTotalsMatched !== true || quote.subscriptionId !== proof.subscriptionId
      || quote.cycleNumber !== proof.cycleNumber || quote.termsHash !== proof.termsHash || quote.discountPercent !== discountPercent
      || !['grossMinor', 'priceMinor', 'taxMinor', 'goodsMinor', 'shippingMinor', 'discountMinor'].every(k => /^(0|[1-9][0-9]{0,15})$/.test(quote[k] || ''))
      || !['inclusive', 'exclusive'].includes(quote.taxMode) || BigInt(quote.grossMinor) <= 0n
      || BigInt(quote.grossMinor) !== BigInt(quote.priceMinor) + (quote.taxMode === 'exclusive' ? BigInt(quote.taxMinor) : 0n)
      || BigInt(quote.priceMinor) !== BigInt(quote.goodsMinor) + BigInt(quote.shippingMinor)) unsupported();
    const terms = `${discountPercent}% off goods on the next controlled renewal only; shipping is not discounted. Next renewal total ${quote.grossMinor} USD cents including tax. Existing recurring authorization remains unchanged; no payment or plan change occurs on acceptance.`;
    return { id: hash({ proof, quote }), terms, expiresAt: proof.expiresAt, pricing: quote, localControlled: true };
  }
  async function acceptRetention(proof, input) {
    object(input, ['quoteId','discountPercent','accepted','idempotencyKey','quote'], ['quoteId','discountPercent','accepted','idempotencyKey','quote']);
    const quote = input.quote;
    if (input.accepted !== true || typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.startsWith('mulch-retention-')
      || quote?.id !== input.quoteId || quote.localControlled !== true || date(quote.expiresAt) <= Date.now()
      || quote.pricing?.subscriptionId !== proof.subscriptionId || quote.pricing?.discountPercent !== input.discountPercent) unsupported();
    const acceptanceId = input.idempotencyKey.slice('mulch-retention-'.length); uuid(acceptanceId);
    // Record a prospective adjustment; do NOT update immutable subscription terms,
    // resurrect terminal cancellation, alter a paid cycle or start a charge.
    const id = acceptanceId, ciphertext = seal({ proof, quote }, id), commandHash = hash({ proof, quote });
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'");
      const locked = await first('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked', [`mulch-customer-subscription:${proof.subscriptionId}`], client);
      if (locked?.locked !== true) unsupported();
      const row = await first('SELECT * FROM mulch_customer_subscriptions WHERE id=$1 FOR UPDATE', [proof.subscriptionId], client);
      const store = row && await models.storeRow(proof.ownerId, proof.storeId, client, true);
      if (!row || store?.plan !== 'premium' || store.owner_id !== proof.ownerId || row.store_id !== proof.storeId || row.owner_id !== proof.ownerId
        || row.account_id !== proof.accountId || row.customer_subject !== proof.customerId || row.terms_hash !== proof.termsHash
        || row.state !== 'active' || row.canceled_at != null || row.issue != null || row.current_cycle + 1 !== proof.cycleNumber
        || new Date(row.next_renewal_at).toISOString() !== proof.nextRenewalAt || date(row.next_renewal_at) <= Date.now()) unsupported();
      const billed = await first('SELECT id FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2', [proof.subscriptionId,proof.cycleNumber], client);
      if (billed) unsupported();
      await client.query(`INSERT INTO mulch_customer_offer_retention_discounts(id,intent_id,store_id,owner_id,subscription_id,cycle_number,
        discount_percent,command_hash,proof_ciphertext) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [id,proof.id,proof.storeId,proof.ownerId,proof.subscriptionId,proof.cycleNumber,input.discountPercent,commandHash,ciphertext]);
      const saved = await first('SELECT * FROM mulch_customer_offer_retention_discounts WHERE id=$1', [id], client);
      if (!saved || saved.command_hash !== commandHash || saved.intent_id !== proof.id) unsupported();
      await client.query('COMMIT');
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; } finally { client.release(); }
    const saved = await first('SELECT * FROM mulch_customer_offer_retention_discounts WHERE id=$1', [id]);
    if (!saved || saved.command_hash !== commandHash || saved.intent_id !== proof.id) unsupported();
    return { status: 'pending' };
  }
  async function readRetention(proof, { idempotencyKey }) {
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.startsWith('mulch-retention-')) unsupported();
    const id = idempotencyKey.slice('mulch-retention-'.length); uuid(id);
    const saved = await first('SELECT * FROM mulch_customer_offer_retention_discounts WHERE id=$1', [id]);
    const base = { intentId: proof.id, subscriptionId: proof.subscriptionId, storeId: proof.storeId, accountId: proof.accountId };
    if (!saved) return { ...base, status: 'unknown' };
    const receipt = open(saved), pricing = receipt.quote.pricing;
    if (saved.intent_id !== proof.id || saved.subscription_id !== proof.subscriptionId || saved.store_id !== proof.storeId
      || hash(receipt) !== saved.command_hash || receipt.proof.customerId !== proof.customerId) return { ...base, discountPercent: saved.discount_percent, status: 'review' };
    const found = await first(`SELECT c.*,o.state AS order_state,o.recorded_at,o.shopify_order_id
      FROM mulch_customer_subscription_cycles c JOIN mulch_shopper_orders o ON o.checkout_id=c.checkout_id
      WHERE c.subscription_id=$1 AND c.cycle_number=$2`, [proof.subscriptionId,saved.cycle_number]);
    if (!found || found.state !== 'paid' || found.order_state !== 'recorded' || !found.recorded_at) return { ...base, discountPercent: saved.discount_percent, status: 'pending' };
    const checkout = await first('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [found.checkout_id]);
    const attempt = await first('SELECT * FROM mulch_fee_attempts WHERE id=$1', [found.attempt_id]);
    const store = await first('SELECT * FROM mulch_fee_stores WHERE id=$1', [proof.storeId]);
    try {
      const capture = verifyCapturedCheckout(checkout, attempt, store), snapshot = openOrderSnapshot(checkout, key);
      if (capture.accountId !== proof.accountId || capture.shopDomain !== proof.shopDomain || attempt.payment_id !== found.payment_id
        || attempt.status !== 'succeeded' || String(attempt.actual_fee_minor) !== String(attempt.fee_minor)
        || ['priceMinor','grossMinor','taxMinor'].some(k => snapshot.cart[k] !== pricing[k])
        || snapshot.config?.retentionPricing?.acceptanceId !== id || String(snapshot.discountMinor) !== pricing.discountMinor) unsupported();
    } catch { return { ...base, discountPercent: saved.discount_percent, status: 'review' }; }
    return { ...base, discountPercent: saved.discount_percent, status: 'succeeded', operationId: saved.id };
  }
  async function retentionForCycle(subscriptionId, cycleNumber) {
    uuid(subscriptionId); if (!(await ready())) unavailable();
    const saved = await first('SELECT * FROM mulch_customer_offer_retention_discounts WHERE subscription_id=$1 AND cycle_number=$2', [subscriptionId,cycleNumber]);
    if (!saved) return null;
    const receipt = open(saved);
    if (hash(receipt) !== saved.command_hash || receipt.proof.subscriptionId !== subscriptionId || receipt.proof.cycleNumber !== cycleNumber) unsupported();
    return { acceptanceId: saved.id, intentId: saved.intent_id, cycleNumber, discountPercent: saved.discount_percent,
      termsHash: receipt.proof.termsHash, pricing: receipt.quote.pricing, noRetry: true, noCatchup: true };
  }
  return Object.freeze({ configured, savedMethodConfigured, ready, customerSession, authorizeSavedMethod, paySavedMethod, createCancellationIntent,
    retentionProvider: Object.freeze({ configured, authorizeIntent, capabilities, quoteRetention, acceptRetention, readRetention, localControlled: true }),
    retentionForCycle });
}

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { FeeEngine } from '@mulch/merchant-fees/src/engine.js';
import { WhopPaymentAdapter } from '@mulch/merchant-fees/src/whop-payment-adapter.js';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { API_VERSION_DATE, WhopProvider } from '@mulch/merchant-fees/src/whop.js';
import { POLICY_VERSION, FeeError } from '@mulch/merchant-fees/src/policy.js';
import { AppError, fail, object, readBody, send, uuid } from './security.js';
import { premium, validateConfig } from './validation.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { createShopperAuthority } from './shopper-authority.js';
import { SHOPPER_CART_QUERY } from './shopper-checkout.js';
import { openOrderSnapshot, snapshotMac, verifyCapturedCheckout } from './shopper-order-contract.js';
import { discountedGoodsMinor, offerDiscountBasisPoints } from './shopper-offer-pricing.js';
import { createCustomerSubscriptionProvider, CustomerSubscriptionPaymentAdapter, CUSTOMER_SUBSCRIPTION_SCOPES } from './customer-subscriptions-provider.js';
import { productionPaymentApproved } from '@mulch/merchant-fees/src/payment-transport.js';
import { createCustomerPaymentReadiness } from './customer-payment-readiness.js';

export { createCustomerSubscriptionProvider, CustomerSubscriptionPaymentAdapter } from './customer-subscriptions-provider.js';
const PERIOD = Object.freeze({ weekly: 7, monthly: 30, quarterly: 90 });
const MAX_CYCLES = 120, MAX_READS = 12, BATCH = 5;
const canonical = v => v && typeof v === 'object' ? Array.isArray(v) ? v.map(canonical)
  : Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const hash = v => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const same = (a, b) => hash(a) === hash(b);
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a)
  && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const iso = v => v instanceof Date ? v.toISOString() : v;
const time = v => Date.parse(iso(v));
const prefix = (v, p) => typeof v === 'string' && new RegExp(`^${p}_[A-Za-z0-9]{1,100}$`).test(v);
const permanentKeys = ['storeId', 'ownerId', 'shopDomain', 'shopId', 'parentAccountId', 'accountId', 'email', 'registeredCountry'];
const samePermanent = (a, b) => permanentKeys.every(k => a?.[k] === b?.[k]);
const unavailable = () => fail('customer_subscriptions_unavailable', 'Subscriptions require installed schema, dedicated approved payment configuration, verified customer authentication and current store authority.', 503);
const conflict = () => fail('customer_subscription_identity_changed', 'The original subscription binding or consent changed. No replacement payment was submitted.', 409);
const notFound = () => fail('not_found', 'Subscription or customer access not found.', 404);
const publicRoute = /^\/api\/customer-subscriptions\/(?:enrollments|stores\/[^/]+\/offers\/[^/]+(?:\/checkouts)?|checkouts\/[^/]+\/offers(?:\/[^/]+(?:\/enrollments\/[^/]+)?)?|[^/]+(?:\/(?:start|cancel|pause))?)$/;
export const matchesCustomerSubscriptionsPublic = pathname => typeof pathname === 'string' && publicRoute.test(pathname);

export async function customerSubscriptionsSchemaReady(pool) {
  if (!pool?.query) return false;
  try {
    const row = (await pool.query(`SELECT to_regclass('mulch_schema_migrations') AS migrations,
      to_regclass('mulch_customer_subscriptions') AS subscriptions,to_regclass('mulch_customer_subscription_cycles') AS cycles,
      to_regclass('mulch_shopper_checkouts') AS checkouts,to_regclass('mulch_fee_attempts') AS attempts,
      to_regclass('mulch_fee_stores') AS fees,to_regclass('mulch_merchant_whop_accounts') AS accounts,
      to_regclass('mulch_shopper_completion_jobs') AS completion,to_regclass('mulch_shopper_orders') AS orders`)).rows[0];
    return !!row && ['migrations', 'subscriptions', 'cycles', 'checkouts', 'attempts', 'fees', 'accounts', 'completion', 'orders'].every(k => !!row[k])
      && (await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=ANY($1::int[])', [[6, 7, 8, 9, 21]])).rows.length === 5;
  } catch { return false; }
}

/** Controlled schedules only: one reviewed physical variant, quantity 1..20.
 * Discounts require the shared encrypted offer-pricing/order proof. Never rewrite
 * a generic catalog checkout or calculate tax from a percentage here. */
export function customerSubscriptionTerms(offer, checkoutRow, snapshot) {
  if (offer?.kind !== 'subscription-rule' || offer.store_id !== checkoutRow.store_id || offer.status !== 'active') notFound();
  const config = validateConfig('subscription-rule', offer.config, 'premium');
  if (!config.priceMinor) fail('customer_subscription_offer_unsupported', 'An explicit USD catalog unit price and tax treatment are required.', 409);
  const input = snapshot.input, item = input?.items?.[0], variant = snapshot.catalog?.variants?.find(v => v.id === item?.variantId);
  if (input?.items?.length !== 1 || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 20
    || !variant || variant.productId !== config.productId || variant.priceMinor !== config.priceMinor
    || snapshot.cart.overrideTaxType !== config.taxMode) {
    fail('customer_subscription_offer_mismatch', 'Only one reviewed physical Shopify variant, quantity 1–20, matching the offered catalog unit price and tax treatment is supported; mixed products or carts require a separate reviewed contract.', 409);
  }
  const discountBasisPoints = offerDiscountBasisPoints(config.discountPercent);
  const adjusted = discountedGoodsMinor((BigInt(config.priceMinor) * BigInt(item.quantity)).toString(), discountBasisPoints);
  const offerHash = hash({ config, version: offer.version }), pricing = snapshot.config?.offerPricing;
  if (discountBasisPoints > 0 && (!pricing || pricing.kind !== 'subscription-rule' || pricing.offerId !== offer.id
    || pricing.offerVersion !== offer.version || pricing.productId !== config.productId
    || !same(pricing.resourceConfig, config) || pricing.basisPoints !== discountBasisPoints
    || ['goodsMinor', 'originalGoodsMinor', 'discountMinor'].some(k => pricing[k] !== adjusted[k]))) {
    fail('customer_subscription_discount_checkout_required', 'Discounts require a trusted offer-bound checkout with exact discounted Shopify order lines and fresh tax/shipping pricing. A generic catalog checkout cannot be repriced.', 409);
  }
  const goodsMinor = adjusted.goodsMinor;
  const shippingMinor = snapshot.shippingMinor ?? (BigInt(snapshot.cart.priceMinor) - BigInt(goodsMinor)).toString();
  if (!/^(0|[1-9][0-9]{0,15})$/.test(shippingMinor) || BigInt(goodsMinor) + BigInt(shippingMinor) !== BigInt(snapshot.cart.priceMinor)
    || BigInt(snapshot.cart.grossMinor) !== BigInt(snapshot.cart.priceMinor) + (config.taxMode === 'exclusive' ? BigInt(snapshot.cart.taxMinor) : 0n)) conflict();
  return Object.freeze({ version: 2, offerId: offer.id, offerVersion: offer.version, title: config.name,
    offerHash, offerConfig: Object.freeze(config), storeId: checkoutRow.store_id,
    initialCheckoutId: checkoutRow.id, currency: 'usd', variantId: item.variantId, shopifyProductId: config.productId,
    quantity: item.quantity, catalogUnitMinor: config.priceMinor, discountMinor: adjusted.discountMinor, discountPercent: config.discountPercent,
    discountBasisPoints, discountRounding: 'aggregate-discount-half-up', goodsMinor, shippingMinor,
    priceMinor: snapshot.cart.priceMinor, grossMinor: snapshot.cart.grossMinor, taxMinor: snapshot.cart.taxMinor,
    taxMode: config.taxMode, cadence: config.cadence, billingPeriodDays: PERIOD[config.cadence], trialDays: config.trialDays,
    trialChargeMinor: '0', trialCreatesOrder: false,
    maximumCycles: MAX_CYCLES, feePolicy: POLICY_VERSION, addedBuyerFeeMinor: '0',
    collectionMode: 'mulch-controlled-saved-method', firstPayment: config.trialDays > 0 ? 'saved-card-after-trial' : 'buyer-confirmed-one-time',
    ...(config.deliveryLeadDays === undefined ? {} : { deliveryPolicy: Object.freeze({ version: 1, kind: 'requested-dispatch',
      anchor: 'renewal-due-at', leadDays: config.deliveryLeadDays, promisedArrival: false }) }),
    freshCyclePricing: true, totalChangeRequiresConsent: true,
    noCatchupCharges: true, failedPaymentRetries: false, cancelFutureRenewals: true, pauseFutureRenewals: true });
}

/** Composition interface:
 * customers.authenticate(req,{storeId,accountId}) MUST validate a real provider
 * customer session/OAuth/capability (issuer/audience/expiry); returns
 * {provider:'whop',subject:'user_...',accountId:'biz_...',expiresAt:ISO}. Never
 * return a subject derived from email or an unverified browser ID.
 * provider = existing ShopperWhopProvider/WhopProvider. subscriptionProvider
 * optionally supplies {guard,setupIntent,member,permissions,paymentProvider}.
 * authority = existing createShopperAuthority. review = existing shopper review.
 * shopperCheckout and shopperOrders = existing concrete controllers.
 * completion = immutable createShopperCompletion; enqueueCheckout is mandatory.
 * Parent retains merchant session, CSRF, paid-owned gates. Public handler adds
 * exact-origin JSON mutations, durable buyer authentication and checkout limits.
 * No constructor I/O. No auto-start. startWorker/stopWorker are explicit host hooks.
 */
export function createCustomerSubscriptions({ pool, env = {}, models, shopify, merchantOnboarding, provider,
  shopperCheckout, shopperOrders, entitlements, authority, review, customers, completion, subscriptionProvider,
  paymentMethods, futureDeliveries, retention } = {}) {
  const settings = Object.freeze({ ...env });
  const native = subscriptionProvider ?? createCustomerSubscriptionProvider({ paymentProvider: provider, env: settings });
  const repository = models?.fees?.repository;
  const paymentReadiness = createCustomerPaymentReadiness({ env: settings, models });
  let storeAuthority = authority;
  if (!storeAuthority && pool?.query && models?.storeRow && entitlements?.access) {
    storeAuthority = createShopperAuthority({ pool, models, entitlements, shopify, merchantOnboarding, env: settings });
  }
  const configured = settings.MULCH_CUSTOMER_SUBSCRIPTIONS_ENABLED === 'yes'
    && settings.MULCH_SHOPPER_CHECKOUT_ENABLED === 'yes' && settings.MULCH_TRANSACTION_FEES_ENABLED === 'yes'
    && settings.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED === 'true' && settings.WHOP_ENVIRONMENT === 'production'
    && settings.WHOP_PLATFORM_ACCOUNT_ID === MERCHANT_WHOP_PARENT && typeof settings.WHOP_API_KEY === 'string' && !!settings.WHOP_API_KEY
    && settings.WHOP_API_KEY !== settings.MULCH_MERCHANT_WHOP_API_KEY && settings.WHOP_API_KEY !== settings.MULCH_BILLING_API_KEY
    && /^[a-fA-F0-9]{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY || '') && !/^0{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY)
    && productionPaymentApproved(settings) && paymentReadiness.configured && provider instanceof WhopProvider
    && typeof customers?.authenticate === 'function' && typeof storeAuthority?.withStore === 'function'
    && typeof storeAuthority?.context === 'function' && !!pool?.connect && !!repository
    && typeof review?.current === 'function' && typeof review?.verify === 'function'
    && shopperCheckout?.configured === true && typeof shopperCheckout?.create === 'function'
    && typeof shopperCheckout?.authorize === 'function' && typeof shopperCheckout?.pay === 'function'
    && typeof shopperCheckout?.rateLimit === 'function' && typeof shopperOrders?.complete === 'function'
    && typeof completion?.enqueueCheckout === 'function'
    && typeof provider?.readProduct === 'function'
    && ['guard', 'setupIntent', 'member', 'permissions'].every(k => typeof native?.[k] === 'function');
  let vault, busy = null, timer = null, stopped = false;
  function pin() {
    if (!configured || native.paymentProvider !== provider || provider.mode !== 'production'
      || provider.env.WHOP_API_KEY !== settings.WHOP_API_KEY || provider.env.WHOP_PLATFORM_ACCOUNT_ID !== MERCHANT_WHOP_PARENT) unavailable();
    provider.guard(); native.guard();
  }
  async function ready() {
    if (!configured) return false;
    try { pin(); return await paymentReadiness.ready() && await customerSubscriptionsSchemaReady(pool); } catch { return false; }
  }
  async function requireReady() { if (!(await ready())) unavailable(); vault ??= new Vault(settings.PAYLOAD_ENCRYPTION_KEY); }
  async function transaction(work, afterCommit) {
    const client = await pool.connect(); let discard = false;
    try {
      let result;
      try { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'"); result = await work(client); await client.query('COMMIT'); }
      catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; }
      // Delivery hooks own their transactions. Only invoke them after the
      // enrollment COMMIT, on this same session under its subscription lock.
      try { return afterCommit ? await afterCommit(result, client) : result; }
      catch (error) { discard = true; throw error; }
    } finally { client.release(discard); }
  }
  async function lock(id, work, suppliedClient) {
    const client = suppliedClient ?? await pool.connect(); let held = false, discard = false;
    try {
      held = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [`mulch-customer-subscription:${id}`])).rows[0]?.locked === true;
      if (!held) fail('customer_subscription_busy', 'This subscription is processing. No second payment was submitted.', 409);
      return await work(client);
    } finally {
      try {
        if (held) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-customer-subscription:${id}`]);
      } catch (error) { discard = true; if (suppliedClient) throw error; }
      finally { if (!suppliedClient) client.release(discard); }
    }
  }
  async function load(id) { uuid(id); const row = (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [id])).rows[0]; if (!row) notFound(); return row; }
  function route(row) {
    if (row.provider !== 'whop' || row.environment !== 'production' || row.api_date !== API_VERSION_DATE
      || row.parent_account_id !== MERCHANT_WHOP_PARENT || row.account_id === MERCHANT_WHOP_PARENT
      || !sameHash(hash(row.terms), row.terms_hash)) conflict();
  }
  async function customer(req, row) {
    let principal;
    try { principal = await customers.authenticate(req, { storeId: row.store_id, accountId: row.account_id }); } catch { notFound(); }
    if (principal?.provider !== 'whop' || !prefix(principal.subject, 'user') || principal.accountId !== row.account_id
      || !Number.isFinite(time(principal.expiresAt)) || time(principal.expiresAt) <= Date.now()
      || (row.customer_subject && principal.subject !== row.customer_subject)) notFound();
    return Object.freeze({ ...principal });
  }
  async function scoped(accountId, deadline) {
    pin(); const result = await native.permissions(accountId, CUSTOMER_SUBSCRIPTION_SCOPES, deadline);
    if (!Array.isArray(result?.data) || CUSTOMER_SUBSCRIPTION_SCOPES.some(action => result.data.filter(v => v.action === action && v.granted === true).length !== 1)) {
      fail('customer_subscription_scopes_required', 'The original shopper credential needs charge/payment reads; a separate parent-verified read-only subscription credential needs setup-intent/member reads.', 503);
    }
  }
  // A succeeded setup authorizes this exact member/method before a first
  // purchase materializes a joined Member. This is not a member-read fallback.
  async function savedMethod(row, deadline) {
    await scoped(row.account_id, deadline);
    const setup = await native.setupIntent(row.setup_intent_id, deadline);
    if (setup?.id !== row.setup_intent_id || setup.account_id !== row.account_id || setup.user?.id !== row.customer_subject
      || setup.member_id !== row.member_id || setup.status !== 'succeeded' || setup.payment_method_id !== row.payment_method_id
      || setup.payment_method_type !== 'card') conflict();
  }
  async function method(row, deadline) {
    await savedMethod(row, deadline);
    const member = await native.member(row.member_id, deadline);
    if (member?.id !== row.member_id || member.account_id !== row.account_id || member.user?.id !== row.customer_subject || member.status !== 'joined') conflict();
  }
  async function renewalBuyer(row, deadline) {
    const original = { subject: row.customer_subject, memberId: row.member_id, setupIntentId: row.setup_intent_id,
      paymentMethodId: row.payment_method_id, methodVersion: 0 };
    if (paymentMethods?.configured !== true || typeof paymentMethods.currentMethodForSubscription !== 'function') return original;
    const selected = await paymentMethods.currentMethodForSubscription(row, deadline);
    if (selected?.subject !== row.customer_subject || selected.memberId !== row.member_id || selected.accountId !== row.account_id
      || !Number.isSafeInteger(selected.version) || selected.version < 0 || !prefix(selected.setupIntentId, 'sint')
      || !prefix(selected.paymentMethodId, 'payt') || selected.version > 0 && selected.nativeVerified !== true) conflict();
    if (selected.version === 0 && (selected.setupIntentId !== row.setup_intent_id || selected.paymentMethodId !== row.payment_method_id)) conflict();
    return { subject: selected.subject, memberId: selected.memberId, setupIntentId: selected.setupIntentId,
      paymentMethodId: selected.paymentMethodId, methodVersion: selected.version,
      ...(selected.version > 0 ? { methodReceiptId: selected.receiptId, originalHash: selected.originalHash } : {}) };
  }
  const deliveryEnabled = () => futureDeliveries?.configured === true && futureDeliveries.executionHooksInstalled === true;
  async function deliveryScope(row, client) {
    return { row: await models.storeRow(row.owner_id, row.store_id, client), storeId: row.store_id,
      accountId: row.account_id, customerId: row.customer_subject, subscriptionId: row.id };
  }
  async function seedNextDelivery(row, client) {
    const policy = row.terms.deliveryPolicy;
    if (!deliveryEnabled() || !policy || !['active','trialing'].includes(row.state) || !row.next_renewal_at
      || row.current_cycle >= MAX_CYCLES || time(row.next_renewal_at) <= Date.now()) return;
    if (policy.version !== 1 || policy.kind !== 'requested-dispatch' || policy.anchor !== 'renewal-due-at'
      || policy.promisedArrival !== false || !Number.isSafeInteger(policy.leadDays) || policy.leadDays < 1 || policy.leadDays > 90) conflict();
    const scope = await deliveryScope(row, client);
    if (await futureDeliveries.hasDelivery({ ...scope, cycleNumber: row.current_cycle + 1 }, { client })) return;
    await futureDeliveries.seedFutureDelivery({ ...scope, cycleNumber: row.current_cycle + 1,
      deliveryAt: new Date(time(row.next_renewal_at) + policy.leadDays * 86400000).toISOString(),
      source: 'accepted-subscription-delivery-policy', policyHash: hash(policy) }, { client });
  }
  async function enrolledProjection(row, client) {
    if (!deliveryEnabled() || !row.terms.deliveryPolicy) return projection(row);
    return lock(row.id, async lockClient => {
      const current = await load(row.id); route(current);
      await seedNextDelivery(current, lockClient);
      return projection(current);
    }, client);
  }
  async function checkout(id) {
    const row = (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [id])).rows[0];
    if (!row) notFound();
    let snapshot;
    try { snapshot = openOrderSnapshot(row, settings.PAYLOAD_ENCRYPTION_KEY); } catch { conflict(); }
    return { row, snapshot };
  }
  function initialCheckoutScope(snapshot) {
    const config = snapshot.config, pricing = config?.offerPricing;
    const operation = pricing?.retentionAgreementId ? 'retention' : pricing?.kind === 'subscription-rule' ? 'subscription'
      : pricing?.kind === 'offer' ? 'upsell' : config?.paymentOperation;
    // Never promote a one-time cart or reservation into subscription authority.
    // Unsealed legacy carts remain supported only on the fully native-approved path.
    if (operation !== undefined && operation !== 'subscription'
      || config?.paymentOperation !== undefined && config.paymentOperation !== 'subscription'
      || paymentReadiness.scoped && config?.paymentOperation !== 'subscription') {
      fail('customer_subscription_offer_checkout_required', 'Prepare a separate trusted subscription-offer checkout before accepting terms, saving a card or submitting the initial payment. The original cart remains unchanged.', 409);
    }
  }
  async function guardInitialCheckout(row, snapshot, attemptId) {
    initialCheckoutScope(snapshot);
    if (!paymentReadiness.scoped) return;
    if (repository.paymentAuthorization !== models.fees.paymentAuthorization) unavailable();
    await repository.paymentAuthorization.assertAllowed({ storeId: row.store_id, ownerId: row.owner_id,
      shopId: row.shop_id, shopDomain: snapshot.binding.shopDomain, parentAccountId: row.parent_account_id,
      accountId: row.account_id, productId: row.product_id, reviewId: row.review_id,
      shippingResourceId: snapshot.review.shipping_resource_id ?? null, shippingVersion: snapshot.review.shipping_version ?? null,
      grossMinor: snapshot.cart.grossMinor, operation: 'subscription',
      ...(attemptId ? { attemptId } : {}) });
  }
  async function offerTerms(id, offerId, token) {
    uuid(id); uuid(offerId); await requireReady();
    const authorized = await shopperCheckout.authorize(id, token);
    const context = await storeAuthority.context(authorized.store_id); premium(context.row.plan);
    const { row, snapshot } = await checkout(id);
    if (row.store_id !== context.row.id || row.owner_id !== context.row.owner_id || row.id !== authorized.id
      || snapshot.binding.shopDomain !== context.row.shop_domain || time(row.expires_at) <= Date.now()) conflict();
    const offer = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule'", [offerId, row.store_id])).rows[0];
    const terms = customerSubscriptionTerms(offer, row, snapshot);
    await guardInitialCheckout(row, snapshot);
    return { row, snapshot, terms, termsHash: hash(terms) };
  }
  async function createOfferCheckout(id, offerId, token, input) {
    uuid(id); uuid(offerId); object(input, ['requestId','confirmed'], ['requestId','confirmed']); uuid(input.requestId);
    if (input.confirmed !== true) fail('customer_subscription_consent_required', 'Explicitly request a separately priced published-offer checkout. This does not charge or enroll you.', 400);
    await requireReady();
    if (typeof shopperCheckout.createWithOffer !== 'function') unavailable();
    const authorized = await shopperCheckout.authorize(id, token), original = await checkout(id);
    if (authorized.id !== original.row.id || authorized.store_id !== original.row.store_id || original.row.engine_input_ciphertext
      || original.row.command_hash || time(original.row.expires_at) <= Date.now()) conflict();
    const context = await storeAuthority.context(original.row.store_id); premium(context.row.plan);
    if (context.row.owner_id !== original.row.owner_id || !samePermanent(context.binding, original.snapshot.binding)) conflict();
    if ((await pool.query('SELECT id FROM mulch_customer_subscriptions WHERE initial_checkout_id=$1 LIMIT 1', [id])).rows.length) conflict();
    const offer = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule'", [offerId, original.row.store_id])).rows[0];
    if (!offer || offer.status !== 'active') notFound();
    const config = validateConfig('subscription-rule', offer.config, 'premium');
    if (!config.priceMinor || original.snapshot.input.items.length !== 1) conflict();
    const created = await shopperCheckout.createWithOffer(original.row.store_id,
      { ...original.snapshot.input, requestId: input.requestId }, { offerId, offerVersion: offer.version });
    const priced = await checkout(created.id);
    if (priced.row.owner_id !== original.row.owner_id || priced.row.store_id !== original.row.store_id
      || priced.row.id === original.row.id || priced.row.engine_input_ciphertext || priced.row.command_hash
      || !samePermanent(priced.snapshot.binding, original.snapshot.binding)) conflict();
    customerSubscriptionTerms(offer, priced.row, priced.snapshot);
    await guardInitialCheckout(priced.row, priced.snapshot);
    // The shared creator independently rechecks owner, exact product/version,
    // unit price, goods discount, shipping, tax, review and policy consent.
    return { id: created.id, offerId, token: created.token, chargePerformed: false,
      enrollmentPath: `/customer-subscriptions/checkouts/${created.id}/offers/${offerId}`, summary: created.summary };
  }
  async function publishedStoreOffer(storeId, offerId) {
    uuid(storeId); uuid(offerId); await requireReady();
    const context = await storeAuthority.context(storeId); premium(context.row.plan);
    const currentReview = await review.current(context.row);
    if (!currentReview || currentReview.enabled !== true || !Number.isFinite(time(currentReview.expires_at))
      || time(currentReview.expires_at) <= Date.now() || !Array.isArray(currentReview.allowed_variants)
      || currentReview.allowed_variants.length < 1) {
      fail('shopper_review_required', 'A current exact-store product, tax and catalog review is required.', 409);
    }
    if (repository.paymentAuthorization) {
      await repository.paymentAuthorization.assertAllowed({ storeId, operation: 'subscription' });
    }
    const offer = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule'", [offerId, storeId])).rows[0];
    if (!offer || offer.status !== 'active') notFound();
    const config = validateConfig('subscription-rule', offer.config, 'premium');
    if (!config.priceMinor) fail('customer_subscription_offer_unsupported', 'An explicit USD catalog unit price and tax treatment are required.', 409);
    const basisPoints = offerDiscountBasisPoints(config.discountPercent);
    const unit = discountedGoodsMinor(config.priceMinor, basisPoints);
    await models.storeRow(context.row.owner_id, context.row.id);
    return {
      available: true, storeId: context.row.id,
      storeName: typeof context.row.name === 'string' && context.row.name.trim() ? context.row.name.trim() : 'Store',
      offerId: offer.id, offerVersion: offer.version, title: config.name,
      cadence: config.cadence, billingPeriodDays: PERIOD[config.cadence],
      catalogUnitMinor: config.priceMinor, unitGoodsMinor: unit.goodsMinor,
      discountPercent: config.discountPercent, trialDays: config.trialDays,
      taxMode: config.taxMode, currency: 'usd',
      allowedVariants: [...currentReview.allowed_variants].sort(),
      ...(config.deliveryLeadDays === undefined ? {} : { deliveryLeadDays: config.deliveryLeadDays }),
      supportedQuantity: { min: 1, max: 20 }
    };
  }
  async function createStoreOfferCheckout(storeId, offerId, input) {
    uuid(storeId); uuid(offerId);
    object(input, ['requestId', 'confirmed', 'variantId', 'quantity', 'billing', 'shippingAddress'],
      ['requestId', 'confirmed', 'variantId', 'quantity', 'billing', 'shippingAddress']);
    uuid(input.requestId);
    if (input.confirmed !== true) fail('customer_subscription_consent_required', 'Explicitly request a separately priced published-offer checkout. This does not charge or enroll you.', 400);
    if (typeof input.variantId !== 'string' || !/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/.test(input.variantId)
      || !Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 20) {
      fail('invalid_input', 'A reviewed Shopify variant and quantity from 1 to 20 are required.', 400);
    }
    await requireReady();
    if (typeof shopperCheckout.createWithOffer !== 'function') unavailable();
    await shopperCheckout.rateLimit(`store:${storeId}:subscription-offer-create`, 30, 60);
    const context = await storeAuthority.context(storeId); premium(context.row.plan);
    const offer = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule'", [offerId, storeId])).rows[0];
    if (!offer || offer.status !== 'active') notFound();
    const config = validateConfig('subscription-rule', offer.config, 'premium');
    if (!config.priceMinor) fail('customer_subscription_offer_unsupported', 'An explicit USD catalog unit price and tax treatment are required.', 409);
    const created = await shopperCheckout.createWithOffer(storeId,
      { requestId: input.requestId, items: [{ variantId: input.variantId, quantity: input.quantity }], billing: input.billing, shippingAddress: input.shippingAddress },
      { offerId, offerVersion: offer.version });
    const priced = await checkout(created.id);
    if (priced.row.owner_id !== context.row.owner_id || priced.row.store_id !== context.row.id
      || priced.row.engine_input_ciphertext || priced.row.command_hash) conflict();
    customerSubscriptionTerms(offer, priced.row, priced.snapshot);
    await guardInitialCheckout(priced.row, priced.snapshot);
    return { id: created.id, offerId, token: created.token, chargePerformed: false,
      enrollmentPath: `/customer-subscriptions/checkouts/${created.id}/offers/${offerId}`, summary: created.summary };
  }
  async function publishedOffers(id, token) {
    uuid(id);
    if (!(await ready())) return { available: false, offers: [], message: 'Customer subscriptions are not enabled for live collection.' };
    const authorized = await shopperCheckout.authorize(id, token);
    const context = await storeAuthority.context(authorized.store_id); premium(context.row.plan);
    const value = await checkout(id);
    if (value.row.id !== authorized.id || value.row.store_id !== context.row.id || value.row.owner_id !== context.row.owner_id
      || value.snapshot.binding.shopDomain !== context.row.shop_domain || time(value.row.expires_at) <= Date.now()) conflict();
    const resources = (await pool.query("SELECT * FROM mulch_app_resources WHERE store_id=$1 AND kind='subscription-rule' AND status='active' ORDER BY created_at,id LIMIT 100", [value.row.store_id])).rows;
    const offers = [];
    for (const resource of resources) {
      try { const terms = customerSubscriptionTerms(resource, value.row, value.snapshot);
        initialCheckoutScope(value.snapshot);
        offers.push({ offerId: resource.id, title: terms.title, cadence: terms.cadence, grossMinor: terms.grossMinor, trialDays: terms.trialDays, discountPercent: terms.discountPercent,
          url: `${settings.APP_ORIGIN}/customer-subscriptions/checkouts/${id}/offers/${resource.id}` });
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (['customer_subscription_discount_checkout_required', 'customer_subscription_offer_checkout_required'].includes(error.code)
          && typeof shopperCheckout.createWithOffer === 'function') {
          const config = validateConfig('subscription-rule', resource.config, 'premium');
          offers.push({ offerId: resource.id, title: config.name, cadence: config.cadence, grossMinor: null,
            requiresOfferCheckout: true, trialDays: config.trialDays, discountPercent: config.discountPercent,
            url: `${settings.APP_ORIGIN}/customer-subscriptions/checkouts/${id}/offers/${resource.id}` });
        }
      }
    }
    await models.storeRow(value.row.owner_id, value.row.store_id);
    return { available: true, offers };
  }
  async function publishOffer(session, row, id, action, input) {
    uuid(id); object(input, ['version','confirmed'], ['version','confirmed']);
    if (input.confirmed !== true || !Number.isSafeInteger(input.version) || input.version < 1) fail('invalid_input', 'Confirm the current exact subscription rule version.', 400);
    if (session?.user?.id !== row.owner_id) notFound();
    return transaction(async client => {
      const current = await models.storeRow(session.user.id, row.id, client, true); premium(current.plan);
      if (current.shop_domain !== row.shop_domain) conflict();
      const resource = (await client.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule' FOR UPDATE", [id,row.id])).rows[0];
      if (!resource || resource.version !== input.version) conflict();
      if (action === 'publish') {
        const config = validateConfig('subscription-rule', resource.config, 'premium');
        if (typeof models.references === 'function') await models.references(client,row.id,'subscription-rule',config,'premium');
        if (!config.priceMinor) fail('customer_subscription_offer_unsupported', 'Publish only an explicit USD catalog unit price and tax treatment.', 409);
        if (config.discountPercent > 0 && typeof shopperCheckout?.createWithOffer !== 'function') fail('customer_subscription_discount_checkout_required', 'Discount publication requires the trusted exact-price Shopify order contract.', 409);
        if (paymentReadiness.scoped && typeof shopperCheckout?.createWithOffer !== 'function') unavailable();
      }
      const target = action === 'publish' ? 'active' : 'configured';
      if (resource.status !== target) {
        if (!['draft','configured','active'].includes(resource.status)) conflict();
        const updated = await client.query('UPDATE mulch_app_resources SET status=$3,updated_at=clock_timestamp() WHERE id=$1 AND store_id=$2 AND version=$4 RETURNING id', [id,row.id,target,input.version]);
        if (updated.rows.length !== 1) conflict();
      }
      return { offerId:id, version:input.version, published:target === 'active', paymentsEnabled:configured, nativeVerified:false };
    });
  }
  function projection(row) {
    return { id: row.id, storeId: row.store_id, offerId: row.offer_id, state: row.state, terms: row.terms,
      currentCycle: row.current_cycle, nextRenewalAt: iso(row.next_renewal_at), canceledAt: iso(row.canceled_at),
      trialEndsAt: iso(row.trial_ends_at), issue: row.issue, provider: 'whop', collectionMode: 'mulch-controlled-saved-method', nativeVerified: false };
  }
  async function readEnrollmentForCustomer(req, checkoutId, offerId, requestId) {
    uuid(checkoutId); uuid(offerId); uuid(requestId);
    const authorized = await shopperCheckout.authorize(checkoutId, req.headers['x-mulch-checkout-token']);
    const principal = await customer(req, authorized);
    const row = (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE store_id=$1 AND customer_subject=$2 AND request_id=$3',
      [authorized.store_id, principal.subject, requestId])).rows[0];
    if (!row) return { enrollment: null };
    route(row);
    if (row.initial_checkout_id !== checkoutId || row.offer_id !== offerId || row.account_id !== authorized.account_id) notFound();
    // Return only the existing receipt. Never refresh offers, provision a method,
    // run delivery hooks, reconcile a cycle, enroll or submit a payment here.
    return { enrollment: projection(row) };
  }
  async function enroll(req, input) {
    object(input, ['requestId', 'checkoutId', 'offerId', 'setupIntentId', 'termsHash', 'accepted', 'allowOffSession'],
      ['requestId', 'checkoutId', 'offerId', 'setupIntentId', 'termsHash', 'accepted', 'allowOffSession']);
    uuid(input.requestId); uuid(input.checkoutId); uuid(input.offerId);
    if (input.accepted !== true || input.allowOffSession !== true || !prefix(input.setupIntentId, 'sint')) {
      fail('customer_subscription_consent_required', 'Explicit acceptance of displayed recurring terms and saved-card future charges is required.', 400);
    }
    // Durable replay is valid after the short cart lease expires. The original
    // buyer capability and genuine provider identity are still mandatory.
    await requireReady();
    const authorized = await shopperCheckout.authorize(input.checkoutId, req.headers['x-mulch-checkout-token']);
    const replayPrincipal = await customer(req, authorized);
    const replayHash = hash({ input, subject: replayPrincipal.subject, accountId: authorized.account_id });
    const replay = (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE store_id=$1 AND customer_subject=$2 AND request_id=$3',
      [authorized.store_id, replayPrincipal.subject, input.requestId])).rows[0];
    if (replay) { route(replay); if (!sameHash(replay.request_hash, replayHash)) conflict(); return enrolledProjection(replay); }
    const prepared = await offerTerms(input.checkoutId, input.offerId, req.headers['x-mulch-checkout-token']);
    if (!sameHash(input.termsHash, prepared.termsHash)) fail('customer_subscription_terms_changed', 'Read and explicitly accept the current exact recurring terms.', 409);
    const principal = await customer(req, prepared.row);
    const requestHash = hash({ input, subject: principal.subject, accountId: prepared.row.account_id });
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`mulch-customer-enrollment:${prepared.row.store_id}:${principal.subject}:${input.requestId}`]);
      const old = (await client.query('SELECT * FROM mulch_customer_subscriptions WHERE store_id=$1 AND customer_subject=$2 AND request_id=$3',
        [prepared.row.store_id, principal.subject, input.requestId])).rows[0];
      if (old) { route(old); if (!sameHash(old.request_hash, requestHash)) conflict(); return old; }
      return storeAuthority.withStore(prepared.row.store_id, async context => {
        premium(context.row.plan); assertBinding(context, { ...prepared.row, shop_domain: prepared.snapshot.binding.shopDomain });
        if (!samePermanent(context.binding, prepared.snapshot.binding)) conflict();
        await guardInitialCheckout(prepared.row, prepared.snapshot);
        await scoped(prepared.row.account_id, context.binding.expiresAt);
        const setup = await native.setupIntent(input.setupIntentId, context.binding.expiresAt);
        if (setup?.id !== input.setupIntentId || setup.account_id !== prepared.row.account_id || setup.user?.id !== principal.subject
          || !prefix(setup.member_id, 'mber') || setup.status !== 'succeeded' || !prefix(setup.payment_method_id, 'payt') || setup.payment_method_type !== 'card') {
          fail('customer_subscription_setup_required', 'The same verified customer must complete a card setup intent on this exact child account before enrollment.', 409);
        }
        const identity = { ...prepared.row, setup_intent_id: setup.id, customer_subject: principal.subject,
          member_id: setup.member_id, payment_method_id: setup.payment_method_id };
        await savedMethod(identity, context.binding.expiresAt);
        const currentOffer = (await client.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule' FOR SHARE", [input.offerId, prepared.row.store_id])).rows[0];
        if (!same(customerSubscriptionTerms(currentOffer, prepared.row, prepared.snapshot), prepared.terms)) conflict();
        await context.assertCurrent();
        if (time(principal.expiresAt) <= Date.now() || time(prepared.row.expires_at) <= Date.now()) conflict();
        if (prepared.terms.trialDays > 0 && await attempt(prepared.row)) conflict();
        const id = randomUUID(), now = new Date().toISOString();
        const trialEnd = prepared.terms.trialDays > 0 ? new Date(time(now) + prepared.terms.trialDays * 86400000).toISOString() : null;
        const row = { id, store_id: prepared.row.store_id, owner_id: prepared.row.owner_id, request_id: input.requestId,
          request_hash: requestHash, offer_id: input.offerId, offer_version: prepared.terms.offerVersion,
          initial_checkout_id: prepared.row.id, provider: 'whop', environment: 'production', api_date: API_VERSION_DATE,
          parent_account_id: MERCHANT_WHOP_PARENT, account_id: prepared.row.account_id, shop_id: prepared.row.shop_id,
          shop_domain: prepared.snapshot.binding.shopDomain, product_id: prepared.row.product_id,
          customer_subject: principal.subject, member_id: setup.member_id, setup_intent_id: setup.id, payment_method_id: setup.payment_method_id,
          terms: prepared.terms, terms_hash: prepared.termsHash, accepted_at: now,
          state: trialEnd ? 'trialing' : 'enrolled', trial_ends_at: trialEnd, next_renewal_at: trialEnd,
          snapshot_ciphertext: vault.seal({ input: prepared.snapshot.input, binding: prepared.snapshot.binding }, `mulch-customer-subscription:${id}`) };
        const keys = Object.keys(row);
        const saved = (await client.query(`INSERT INTO mulch_customer_subscriptions(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
          keys.map(k => k === 'terms' ? JSON.stringify(row[k]) : row[k]))).rows[0];
        await client.query('INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,checkout_id,state) VALUES($1,$2,0,$3,$4,$5)', [randomUUID(), id, now, trialEnd ? null : prepared.row.id, trialEnd ? 'trial' : 'planned']);
        return saved;
      });
    }, enrolledProjection);
  }
  function assertBinding(context, row) {
    if (context.row?.id !== row.store_id || context.row.owner_id !== row.owner_id || context.row.shop_domain !== row.shop_domain
      || context.row.consent !== true || context.binding?.accountId !== row.account_id || context.binding.shopId !== row.shop_id
      || context.binding.parentAccountId !== MERCHANT_WHOP_PARENT || context.binding.storeId !== row.store_id
      || context.binding.ownerId !== row.owner_id || context.binding.shopDomain !== row.shop_domain
      || !Number.isFinite(context.binding.expiresAt) || context.binding.expiresAt <= Date.now()) conflict();
    premium(context.row.plan);
  }
  async function attempt(checkoutRow) {
    const rows = (await pool.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1 AND command_key=$2', [checkoutRow.store_id, `mulch-checkout-${checkoutRow.id}`])).rows;
    if (rows.length > 1) conflict(); const saved = rows[0];
    if (saved && (saved.order_reference !== `mulch-checkout:${checkoutRow.id}` || !sameHash(saved.request_hash, checkoutRow.command_hash))) conflict();
    return saved ?? null;
  }
  async function ledgerBinding(row) {
    route(row);
    const store = await repository.getStore(row.store_id);
    const saved = (await pool.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1 AND owner_id=$2', [row.store_id, row.owner_id])).rows[0];
    const app = (await pool.query('SELECT id,owner_id,shop_domain FROM mulch_app_stores WHERE id=$1', [row.store_id])).rows[0];
    if (store.id !== row.store_id || store.merchant_id !== row.owner_id || store.shop_domain !== row.shop_domain
      || store.account_id !== row.account_id || store.product_id !== row.product_id || app?.owner_id !== row.owner_id || app.shop_domain !== row.shop_domain
      || saved?.account_id !== row.account_id || saved.owner_id !== row.owner_id || saved.shop_id !== row.shop_id || saved.shop_domain !== row.shop_domain
      || saved.parent_account_id !== MERCHANT_WHOP_PARENT || saved.external_id !== `mulch-store:${row.store_id}` || saved.state !== 'bound') conflict();
    return store;
  }
  async function cycle(row, number = row.current_cycle) {
    const found = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2', [row.id, number])).rows[0];
    if (!found) conflict(); return found;
  }
  async function retentionAgreement(row, number, client = pool) {
    // Agreement discovery is independent of feature flags and injected runtime
    // methods. Only an authoritative absent optional table or empty successful
    // read proves absence; read failures must never select baseline collection.
    const schema = (await client.query("SELECT to_regclass('mulch_customer_retention_agreements') AS agreements")).rows;
    if (schema.length !== 1 || !Object.hasOwn(schema[0], 'agreements')) {
      fail('customer_retention_unavailable', 'Accepted retention could not be determined. No checkout or payment was submitted.', 503);
    }
    if (schema[0].agreements === null) return null;
    if (!schema[0].agreements) fail('customer_retention_unavailable', 'Accepted retention could not be determined. No checkout or payment was submitted.', 503);
    const agreements = (await client.query('SELECT * FROM mulch_customer_retention_agreements WHERE subscription_id=$1 AND cycle_number=$2', [row.id, number])).rows;
    if (!agreements.length) return null;
    const agreement = agreements[0];
    if (agreements.length !== 1 || agreement.subscription_id !== row.id || agreement.cycle_number !== number
      || agreement.store_id !== row.store_id || agreement.owner_id !== row.owner_id) conflict();
    if (retention?.configured !== true || !['ready', 'forCycle', 'createCycleCheckout', 'assertCheckout', 'guardAcceptedCycle']
      .every(k => typeof retention?.[k] === 'function') || await retention.ready() !== true) {
      fail('customer_retention_unavailable', 'The accepted next-cycle discount requires its available execution runtime. No baseline checkout or payment is permitted.', 503);
    }
    const adjustment = await retention.forCycle(row.id, number, client);
    const contract = adjustment?.contract, prices = adjustment?.pricing;
    if (!adjustment || adjustment.acceptanceId !== agreement.id || adjustment.quoteId !== agreement.quote_id
      || adjustment.intentId !== agreement.intent_id || adjustment.cycleNumber !== number
      || adjustment.termsHash !== row.terms_hash || adjustment.agreementTermsHash !== agreement.terms_hash
      || !contract || !sameHash(hash(contract), agreement.terms_hash) || contract.subscriptionId !== row.id
      || contract.cycleNumber !== number || contract.subscriptionTermsHash !== row.terms_hash
      || iso(contract.dueAt) !== iso(row.next_renewal_at)
      || contract.binding?.store_id !== row.store_id || contract.binding.owner_id !== row.owner_id
      || contract.binding.account_id !== row.account_id || contract.binding.shop_id !== row.shop_id
      || contract.binding.shop_domain !== row.shop_domain || !prices || !same(prices, contract.totals)
      || prices.taxMode !== row.terms.taxMode || ['originalGoodsMinor', 'goodsMinor', 'discountMinor', 'shippingMinor', 'priceMinor', 'taxMinor', 'grossMinor']
        .some(k => typeof prices[k] !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(prices[k]) || BigInt(prices[k]) > BigInt(Number.MAX_SAFE_INTEGER))) conflict();
    return adjustment;
  }
  async function markReview(row, issue) {
    await pool.query("UPDATE mulch_customer_subscriptions SET state='review',issue=$2,next_renewal_at=NULL,updated_at=clock_timestamp() WHERE id=$1 AND state NOT IN ('canceled','failed','review')", [row.id, issue]);
  }
  function cycleCommand(checkoutRow) {
    if (!checkoutRow?.engine_input_ciphertext) return null;
    let intent;
    try { intent = vault.open(checkoutRow.engine_input_ciphertext, `mulch-shopper-command:${checkoutRow.id}`); } catch { conflict(); }
    if (!sameHash(snapshotMac(settings.PAYLOAD_ENCRYPTION_KEY, 'engine-command', intent), checkoutRow.command_hash)) conflict();
    return intent;
  }
  function cycleBuyer(row, checkoutRow, intent = cycleCommand(checkoutRow)) {
    const original = { subject: row.customer_subject, memberId: row.member_id,
      setupIntentId: row.setup_intent_id, paymentMethodId: row.payment_method_id, methodVersion: 0 };
    if (!intent) return original;
    if (intent.savedBuyer) {
      const saved = intent.savedBuyer;
      if (checkoutRow.id !== row.initial_checkout_id || saved.subject !== original.subject || saved.accountId !== row.account_id
        || saved.memberId !== original.memberId || saved.paymentMethodId !== original.paymentMethodId || saved.methodVersion !== 0
        || intent.credential?.memberId !== original.memberId || intent.credential?.paymentMethodId !== original.paymentMethodId
        || intent.credential?.offSession !== false || intent.subscriptionBuyer) conflict();
      return original;
    }
    if (!intent.subscriptionBuyer) {
      if (typeof intent.credential === 'object' && (intent.credential.memberId !== original.memberId
        || intent.credential.paymentMethodId !== original.paymentMethodId)) conflict();
      return original; // Read-only reconciliation of original legacy commands.
    }
    const saved = intent.subscriptionBuyer;
    if (saved.subject !== row.customer_subject || saved.memberId !== row.member_id
      || !prefix(saved.setupIntentId, 'sint') || !prefix(saved.paymentMethodId, 'payt')
      || !Number.isSafeInteger(saved.methodVersion) || saved.methodVersion < 0
      || intent.credential?.memberId !== saved.memberId || intent.credential?.paymentMethodId !== saved.paymentMethodId) conflict();
    return saved;
  }
  async function verifiedBuyer(payment, row, checkoutRow, paymentId) {
    const command = cycleCommand(checkoutRow), buyer = cycleBuyer(row, checkoutRow, command);
    if (payment?.id !== paymentId || payment.account_id !== row.account_id || payment.user?.id !== buyer.subject
      || payment.member_id != null && payment.member_id !== buyer.memberId
      || payment.payment_method_id != null && payment.payment_method_id !== buyer.paymentMethodId) conflict();
    if (payment.member_id == null) {
      // Native payments may hide the Member without member-read permission.
      // Only an exact MAC-checked private saved-card command may supply that
      // identity, with fresh setup permission/account/user/member/card proof.
      // Legacy/CTok commands and receipts alone never gain this authority.
      if (!command || (!command.savedBuyer && !command.subscriptionBuyer) || (command.savedBuyer && command.subscriptionBuyer)
        || checkoutRow.store_id !== row.store_id || checkoutRow.owner_id !== row.owner_id
        || checkoutRow.account_id !== row.account_id || checkoutRow.parent_account_id !== row.parent_account_id
        || command.orderReference !== `mulch-checkout:${checkoutRow.id}`
        || !prefix(buyer.subject, 'user') || !prefix(buyer.memberId, 'mber') || !prefix(buyer.setupIntentId, 'sint')
        || !prefix(buyer.paymentMethodId, 'payt') || !Number.isSafeInteger(buyer.methodVersion) || buyer.methodVersion < 0
        || buyer.methodVersion === 0 && (buyer.setupIntentId !== row.setup_intent_id || buyer.paymentMethodId !== row.payment_method_id)
        || buyer.accountId != null && buyer.accountId !== row.account_id
        || !same(command.credential, { memberId: buyer.memberId, paymentMethodId: buyer.paymentMethodId,
          offSession: command.savedBuyer ? false : true })
        || payment.payment_method_id == null || payment.payment_method_id !== buyer.paymentMethodId) conflict();
      const deadline = Date.now() + 15000;
      await savedMethod({ ...row, customer_subject: buyer.subject, member_id: buyer.memberId,
        setup_intent_id: buyer.setupIntentId, payment_method_id: buyer.paymentMethodId }, deadline);
      if (deadline <= Date.now()) conflict();
    }
    // Project only the original buyer-present SCA as unpaid pending; never infer
    // capture or replace its method, payment or action. The fee adapter is unchanged.
    return checkoutRow.id === row.initial_checkout_id && command?.savedBuyer && command.credential?.offSession === false
      && payment.status === 'requires_action' && payment.paid_at == null ? { ...payment, status: 'pending' } : payment;
  }
  function readEngine(row, checkoutRow) {
    cycleBuyer(row, checkoutRow);
    const reads = { payment: async id => verifiedBuyer(await provider.payment(id), row, checkoutRow, id),
      applicationFee: id => provider.applicationFee(id) };
    return new FeeEngine({ repository, adapter: new WhopPaymentAdapter({ provider: reads }), vault });
  }
  async function reconcileCycle(row, savedCycle, lockClient) {
    if (['paid', 'failed', 'review', 'trial'].includes(savedCycle.state)) return projection(await load(row.id));
    if (savedCycle.reconcile_count >= MAX_READS) { await markReview(row, 'reconciliation_exhausted'); return projection(await load(row.id)); }
    await pool.query('UPDATE mulch_customer_subscription_cycles SET reconcile_count=reconcile_count+1,next_check_at=clock_timestamp()+interval \'60 seconds\',updated_at=clock_timestamp() WHERE id=$1 AND reconcile_count<$2 AND state NOT IN (\'paid\',\'failed\',\'review\')', [savedCycle.id, MAX_READS]);
    const found = await checkout(savedCycle.checkout_id), payment = await attempt(found.row);
    if (!payment?.payment_id) {
      if (payment?.status === 'failed') {
        await pool.query("UPDATE mulch_customer_subscription_cycles SET state='failed',attempt_id=$2,updated_at=clock_timestamp() WHERE id=$1", [savedCycle.id, payment.id]);
        await pool.query("UPDATE mulch_customer_subscriptions SET state='failed',issue='payment_failed',next_renewal_at=NULL,updated_at=clock_timestamp() WHERE id=$1 AND state NOT IN ('canceled','failed','review')", [row.id]);
      } else if (savedCycle.submission_started_at && savedCycle.reconcile_count >= MAX_READS - 1) await markReview(row, 'outcome_unknown');
      return projection(await load(row.id)); // Never POST to recover an unknown or missing payment ID.
    }
    await ledgerBinding(row); pin();
    await paymentReadiness.assertReserved(found.row, payment, found.snapshot,
      found.snapshot.config?.offerPricing?.retentionAgreementId ? 'retention' : 'subscription');
    await readEngine(row, found.row).reconcile(payment.id); // Original sealed buyer/payment and collected fees, never POST.
    const latest = await attempt(found.row);
    if (savedCycle.payment_id && savedCycle.payment_id !== latest.payment_id) conflict();
    await pool.query("UPDATE mulch_customer_subscription_cycles SET attempt_id=$2,payment_id=$3,state=$4,updated_at=clock_timestamp() WHERE id=$1 AND state NOT IN ('paid','failed','review')",
      [savedCycle.id, latest.id, latest.payment_id, latest.status === 'failed' ? 'failed' : latest.status === 'review' ? 'review' : 'pending']);
    // Immutable completion queue remains the reliable writeback owner. Direct
    // complete below is also safe: it keeps native lookup, write-start fencing,
    // exact-money capture, original Shopify ownership and inventory safeguards.
    await completion.enqueueCheckout(found.row.id);
    if (latest.status === 'failed') {
      await pool.query("UPDATE mulch_customer_subscriptions SET state='failed',issue='payment_failed',next_renewal_at=NULL,updated_at=clock_timestamp() WHERE id=$1 AND state NOT IN ('canceled','failed','review')", [row.id]);
      return projection(await load(row.id));
    }
    if (latest.status === 'review') { await markReview(row, 'payment_review'); return projection(await load(row.id)); }
    if (latest.status !== 'succeeded' || !latest.counted_at || latest.actual_fee_minor !== latest.fee_minor) {
      if (savedCycle.reconcile_count >= MAX_READS - 1) await markReview(row, 'reconciliation_exhausted');
      return projection(await load(row.id));
    }
    verifyCapturedCheckout(found.row, latest, await ledgerBinding(row));
    const order = await shopperOrders.complete(found.row.id);
    if (order?.state === 'review') { await markReview(row, 'payment_review'); return projection(await load(row.id)); }
    if (order?.state !== 'recorded') {
      if (savedCycle.reconcile_count >= MAX_READS - 1) await markReview(row, 'reconciliation_exhausted');
      return projection(await load(row.id));
    }
    if (found.snapshot.config?.delivery) {
      if (!deliveryEnabled() || !lockClient) conflict();
      await futureDeliveries.finalizeOrder({ ...await deliveryScope(row, lockClient), checkoutId: found.row.id,
        shopifyOrderId: order.shopifyOrderId }, { client: lockClient });
    }
    await transaction(async client => {
      await client.query("UPDATE mulch_customer_subscription_cycles SET state='paid',updated_at=clock_timestamp() WHERE id=$1 AND state NOT IN ('paid','failed','review')", [savedCycle.id]);
      const current = (await client.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1 FOR UPDATE', [row.id])).rows[0];
      const anchor = savedCycle.cycle_number === 0 ? time(latest.counted_at) : time(savedCycle.due_at);
      const next = new Date(anchor + row.terms.billingPeriodDays * 86400000).toISOString();
      if (['enrolled', 'active', 'trialing'].includes(current.state)) {
        await client.query("UPDATE mulch_customer_subscriptions SET state='active',issue=NULL,current_cycle=$2,next_renewal_at=$3,updated_at=clock_timestamp() WHERE id=$1", [row.id, savedCycle.cycle_number, next]);
      } else if (current.state === 'canceling') {
        await client.query("UPDATE mulch_customer_subscriptions SET state='canceled',next_renewal_at=NULL,updated_at=clock_timestamp() WHERE id=$1", [row.id]);
      }
    });
    const updated = await load(row.id);
    if (lockClient) await seedNextDelivery(updated, lockClient);
    return projection(updated);
  }
  function initialBinding(row, first, found, original = row, originalCheckout) {
    route(row);
    if (row.state !== 'enrolled' || row.current_cycle !== 0 || row.canceled_at || row.trial_ends_at
      || row.terms.trialDays !== 0 || row.terms.initialCheckoutId !== row.initial_checkout_id || row.terms.storeId !== row.store_id
      || row.terms.offerId !== row.offer_id || row.terms.offerVersion !== row.offer_version
      || !Number.isFinite(time(row.accepted_at)) || time(row.accepted_at) > Date.now()
      || !prefix(row.customer_subject, 'user') || !prefix(row.member_id, 'mber') || !prefix(row.payment_method_id, 'payt')
      || !prefix(row.setup_intent_id, 'sint') || first.subscription_id !== row.id || first.cycle_number !== 0
      || first.checkout_id !== row.initial_checkout_id || !['planned','submitting'].includes(first.state)) conflict();
    for (const k of ['store_id','owner_id','initial_checkout_id','offer_id','offer_version','account_id','shop_id','shop_domain','product_id',
      'customer_subject','member_id','payment_method_id','setup_intent_id','terms_hash','snapshot_ciphertext','accepted_at']) {
      if (iso(row[k]) !== iso(original[k])) conflict();
    }
    const c = found.row, snapshot = found.snapshot;
    if (originalCheckout && ['id','store_id','owner_id','account_id','shop_id','product_id','parent_account_id',
      'snapshot_ciphertext','binding_hash','review_id','review_hash','cart_hash','config_hash','price_minor','gross_minor',
      'tax_minor','tax_mode','expires_at'].some(k => iso(c[k]) !== iso(originalCheckout[k]))) conflict();
    let accepted;
    try { accepted = vault.open(row.snapshot_ciphertext, `mulch-customer-subscription:${row.id}`); } catch { conflict(); }
    const shipping = snapshot.shippingMinor ?? (BigInt(snapshot.cart.priceMinor) - BigInt(row.terms.goodsMinor)).toString();
    if (c.id !== row.initial_checkout_id || c.store_id !== row.store_id || c.owner_id !== row.owner_id
      || c.account_id !== row.account_id || c.shop_id !== row.shop_id || c.product_id !== row.product_id
      || c.parent_account_id !== row.parent_account_id || snapshot.binding.shopDomain !== row.shop_domain
      || !samePermanent(snapshot.binding, accepted.binding) || !same(snapshot.input, accepted.input)
      || !samePermanent(snapshot.binding, { ...accepted.binding, storeId: row.store_id, ownerId: row.owner_id,
        accountId: row.account_id, shopId: row.shop_id, shopDomain: row.shop_domain, parentAccountId: row.parent_account_id })
      || ['priceMinor','grossMinor','taxMinor'].some(k => snapshot.cart[k] !== row.terms[k])
      || shipping !== row.terms.shippingMinor || snapshot.cart.overrideTaxType !== row.terms.taxMode
      || snapshot.input.items.length !== 1 || snapshot.input.items[0].variantId !== row.terms.variantId
      || snapshot.input.items[0].quantity !== row.terms.quantity
      || snapshot.catalog.variants.find(v => v.id === row.terms.variantId)?.productId !== row.terms.shopifyProductId
      || snapshot.catalog.variants.find(v => v.id === row.terms.variantId)?.priceMinor !== row.terms.catalogUnitMinor
      || time(c.expires_at) <= Date.now()) conflict();
    if (c.engine_input_ciphertext || c.command_hash) {
      let command;
      try { command = vault.open(c.engine_input_ciphertext, `mulch-shopper-command:${c.id}`); } catch { conflict(); }
      if (!command.savedBuyer) conflict();
      cycleBuyer(row, c);
    }
  }
  async function currentInitial(req, original, first, context, originalCheckout) {
    const row = await load(original.id), savedCycle = await cycle(row, 0), found = await checkout(original.initial_checkout_id);
    if (savedCycle.id !== first.id) conflict();
    initialBinding(row, savedCycle, found, original, originalCheckout); assertBinding(context, row);
    if (!samePermanent(context.binding, found.snapshot.binding)) conflict();
    const savedAttempt = await attempt(found.row);
    await guardInitialCheckout(found.row, found.snapshot, savedAttempt?.id);
    await savedMethod(row, Math.min(context.binding.expiresAt, time(found.row.expires_at)));
    const principal = await customers.authenticateForCheckout(req, { storeId: row.store_id, accountId: row.account_id,
      checkoutId: row.initial_checkout_id, offerId: row.offer_id, subject: row.customer_subject }, context);
    if (principal?.provider !== 'whop' || principal.subject !== row.customer_subject || principal.accountId !== row.account_id
      || !Number.isFinite(time(principal.expiresAt)) || time(principal.expiresAt) <= Date.now()) notFound();
    const latest = await load(row.id), latestCycle = await cycle(latest, 0);
    if (latestCycle.id !== first.id) conflict();
    initialBinding(latest, latestCycle, await checkout(row.initial_checkout_id), original, originalCheckout);
    assertBinding(context, latest);
    if (!Number.isFinite(context.native?.deadline) || context.native.deadline <= Date.now()) conflict();
    return { subject: row.customer_subject, accountId: row.account_id, memberId: row.member_id,
      paymentMethodId: row.payment_method_id, methodVersion: 0 };
  }
  async function start(req, id, input) {
    object(input, ['confirmed','termsHash'], ['confirmed','termsHash']);
    if (input.confirmed !== true) fail('customer_subscription_consent_required', 'Explicit confirmation of the accepted first purchase is required.', 400);
    await requireReady(); const initial = await load(id); route(initial); await customer(req, initial);
    if (!sameHash(input.termsHash, initial.terms_hash)) fail('customer_subscription_terms_changed', 'Confirm the exact immutable accepted recurring terms.', 409);
    await shopperCheckout.authorize(initial.initial_checkout_id, req.headers['x-mulch-checkout-token']);
    return lock(id, async lockClient => {
      const row = await load(id), first = await cycle(row, 0);
      route(row); await customer(req, row);
      if (!sameHash(input.termsHash, row.terms_hash) || row.terms_hash !== initial.terms_hash
        || first.subscription_id !== row.id || first.cycle_number !== 0 || first.checkout_id !== row.initial_checkout_id
        || row.terms.initialCheckoutId !== row.initial_checkout_id || row.terms.storeId !== row.store_id) conflict();
      if (first.submission_started_at) return reconcileCycle(row, first, lockClient);
      const found = await checkout(first.checkout_id), saved = await attempt(found.row);
      if (saved?.first_submit_at || saved?.payment_id) return reconcileCycle(row, first, lockClient);
      // Never take over any previously sealed command, attempt or ambiguous slot.
      if (saved || found.row.engine_input_ciphertext || found.row.command_hash) conflict();
      initialBinding(row, first, found, initial);
      if (typeof shopperCheckout.payWithSavedMethod !== 'function' || typeof customers.authenticateForCheckout !== 'function') unavailable();
      await guardInitialCheckout(found.row, found.snapshot);
      await storeAuthority.withStore(row.store_id, async context => {
        assertBinding(context, row);
        await currentInitial(req, row, first, context, found.row);
        await context.assertCurrent();
        // This committed marker survives every thrown/ambiguous outcome. It is
        // intentionally stricter than the one-time shopper core's replay behavior.
        const marked = await pool.query("UPDATE mulch_customer_subscription_cycles SET submission_started_at=clock_timestamp(),state='submitting',updated_at=clock_timestamp() WHERE id=$1 AND submission_started_at IS NULL RETURNING id", [first.id]);
        if (marked.rows.length !== 1) conflict();
      });
      // Release this read-only Shopify ownership lock before the concrete
      // shopper controller acquires the SAME store lock and rechecks everything.
      try { await shopperCheckout.payWithSavedMethod(first.checkout_id, req.headers['x-mulch-checkout-token'], {
        credential: { memberId: row.member_id, paymentMethodId: row.payment_method_id, offSession: false },
        verifyBuyer: context => currentInitial(req, row, first, context, found.row) }); }
      catch (error) {
        console.error({ event: 'mulch_subscription_cycle0_error', subscriptionId: row.id, cycleId: first.id, code: error?.code || 'unknown', status: error?.status || null });
        await pool.query("UPDATE mulch_customer_subscription_cycles SET state='unknown',updated_at=clock_timestamp() WHERE id=$1 AND state='submitting'", [first.id]);
      }
      return reconcileCycle(row, await cycle(row, 0), lockClient);
    });
  }
  async function currentRenewal(context, row, checkoutRow, snapshot, { readCatalog = true, buyer, retained, savedCycle, attemptId, firstTrialCharge = false } = {}) {
    const fresh = await context.assertCurrent();
    assertBinding({ ...context, ...fresh }, row);
    if (!samePermanent(fresh?.binding ?? context.binding, snapshot.binding)) conflict();
    const state = await load(row.id);
    if (!['active', 'trialing'].includes(state.state) || state.canceled_at) conflict();
    if (time(checkoutRow.expires_at) <= Date.now()) conflict();
    const agreement = await retentionAgreement(row, savedCycle?.cycle_number);
    if (agreement ? !retained || !same(agreement, retained.adjustment) : retained) conflict();
    const approved = await review.current(context.row);
    if (!same(approved && Object.fromEntries(Object.keys(snapshot.review).map(k => [k, iso(approved[k])])), snapshot.review)
      || time(approved.expires_at) <= Date.now()) conflict();
    const resource = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='shipping'", [snapshot.review.shipping_resource_id, row.store_id])).rows[0];
    if (!resource || !same({ id: resource.id, version: resource.version, status: resource.status, config: resource.config }, snapshot.config.shipping)) conflict();
    if (row.terms.discountBasisPoints > 0) {
      const offer = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='subscription-rule'", [row.offer_id, row.store_id])).rows[0];
      if (!offer || offer.status !== 'active' || offer.version !== row.offer_version
        || !sameHash(hash({config: validateConfig('subscription-rule', offer.config, 'premium'), version:offer.version}), row.terms.offerHash)) conflict();
    }
    const product = await provider.readProduct(row.product_id, row.account_id, context.binding.expiresAt);
    if (product?.id !== row.product_id || product.accountId !== row.account_id || product.taxCodeId !== snapshot.review.tax_code_id
      || product.collectShippingAddress !== true) conflict();
    // Catalog is verified at entry and immediately before POST. Quote bracketing
    // still rechecks owner/account/product/review/consent/method, without exceeding
    // the existing Shopify capability's immutable sixteen-read budget.
    if (readCatalog && !retained) {
    const data = await context.native.read(SHOPPER_CART_QUERY, { ids: snapshot.review.allowed_variants });
    if (data?.shop?.id !== row.shop_id || data.shop.myshopifyDomain !== row.shop_domain || data.shop.currencyCode !== 'USD'
      || data.shop.taxesIncluded !== snapshot.catalog.shop.taxesIncluded || data.shop.taxShipping !== snapshot.catalog.shop.taxShipping
      || !Array.isArray(data.nodes) || data.nodes.length !== snapshot.catalog.variants.length) conflict();
    for (const variant of snapshot.catalog.variants) {
      const nodes = data.nodes.filter(v => v?.id === variant.id), node = nodes[0];
      const price = /^\d+(?:\.\d{1,2})?$/.test(node?.price || '') ? (() => { const [w, f = ''] = node.price.split('.'); return (BigInt(w) * 100n + BigInt(f.padEnd(2, '0'))).toString(); })() : null;
      if (nodes.length !== 1 || node.__typename !== 'ProductVariant' || price !== variant.priceMinor || node.taxable !== true
        || node.requiresComponents !== false || node.inventoryItem?.requiresShipping !== true || node.product?.id !== variant.productId
        || node.product.title !== variant.title || node.product.status !== 'ACTIVE' || node.product.requiresSellingPlan !== false
        || node.product.sellingPlanGroups?.nodes?.length !== 0) conflict();
    }
    }
    const proof = await review.verify(context.row, snapshot.cart, context.binding);
    if (proof?.approved !== true || proof.storeId !== row.store_id || proof.ownerId !== row.owner_id || proof.accountId !== row.account_id
      || proof.shopId !== row.shop_id || proof.productId !== row.product_id || proof.reference !== `shopper-review:${checkoutRow.review_id}`
      || !Number.isFinite(time(proof.expiresAt)) || time(proof.expiresAt) <= Date.now()) conflict();
    const consent = await pool.query('SELECT id FROM mulch_app_consents WHERE store_id=$1 AND user_id=$2 AND policy_version=$3', [row.store_id, row.owner_id, POLICY_VERSION]);
    if (consent.rows.length !== 1) conflict();
    if (firstTrialCharge && (row.state !== 'trialing' || row.current_cycle !== 0 || row.terms.trialDays <= 0 || savedCycle?.cycle_number !== 1)) conflict();
    await (firstTrialCharge ? savedMethod : method)(buyer ? { ...row, setup_intent_id: buyer.setupIntentId, payment_method_id: buyer.paymentMethodId,
      member_id: buyer.memberId, customer_subject: buyer.subject } : row, Math.min(context.binding.expiresAt, time(proof.expiresAt)));
    if (retained) await retention.guardAcceptedCycle(row, savedCycle, checkoutRow, snapshot, retained.adjustment, { context, readCatalog });
    await ledgerBinding(row); pin(); const last = await context.assertCurrent(); assertBinding({ ...context, ...last }, row);
    if (Math.min(context.native.deadline, context.binding.expiresAt, time(proof.expiresAt), time(checkoutRow.expires_at)) <= Date.now()) conflict();
    if (repository.paymentAuthorization) {
      const input = {storeId:row.store_id,ownerId:row.owner_id,shopId:row.shop_id,shopDomain:row.shop_domain,
        parentAccountId:MERCHANT_WHOP_PARENT,accountId:row.account_id,productId:row.product_id,reviewId:checkoutRow.review_id,
        shippingResourceId:snapshot.review.shipping_resource_id ?? null,shippingVersion:snapshot.review.shipping_version ?? null,
        grossMinor:snapshot.cart.grossMinor,operation:retained ? 'retention' : 'subscription',...(attemptId ? {attemptId} : {})};
      await repository.paymentAuthorization.assertAllowed(input);
    }
  }
  async function renewLocked(row, lockClient) {
    route(row);
    const previous = await cycle(row);
    if (!['paid', 'failed', 'review', 'trial'].includes(previous.state)) return reconcileCycle(row, previous, lockClient);
    if (!['active', 'trialing'].includes(row.state) || row.canceled_at || !row.next_renewal_at || time(row.next_renewal_at) > Date.now()) return projection(row);
    if (previous.state !== 'paid' && !(previous.state === 'trial' && row.state === 'trialing' && row.current_cycle === 0
      && row.terms.trialDays > 0 && !previous.checkout_id && !previous.payment_id && !previous.attempt_id && !previous.submission_started_at
      && iso(row.trial_ends_at) === iso(row.next_renewal_at))) { await markReview(row, 'payment_review'); return projection(await load(row.id)); }
    if (row.current_cycle >= MAX_CYCLES) { await markReview(row, 'cycle_limit'); return projection(await load(row.id)); }
    if (Date.now() - time(row.next_renewal_at) > 86400000) { await markReview(row, 'missed_renewal_window'); return projection(await load(row.id)); }
    const number = row.current_cycle + 1;
    let next = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=$2', [row.id, number])).rows[0];
    if (!next) {
      next = (await pool.query('INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at) VALUES($1,$2,$3,$4) RETURNING *', [randomUUID(), row.id, number, row.next_renewal_at])).rows[0];
    }
    if (next.submission_started_at) return reconcileCycle(row, next, lockClient); // Absolute no-recharge rule.
    // Derived only from the immutable, validated no-money trial receipt above.
    // Carry it across the active/current-cycle transition and every quote guard.
    const firstTrialCharge = previous.state === 'trial' && row.state === 'trialing' && row.current_cycle === 0 && number === 1;
    let saved;
    try { saved = vault.open(row.snapshot_ciphertext, `mulch-customer-subscription:${row.id}`); } catch { conflict(); }
    // The concrete creator obtains its own Shopify lock. Never call it while
    // holding a second ownership capability for the same shop.
    const scope = deliveryEnabled() ? await deliveryScope(row, lockClient) : null;
    const agreement = await retentionAgreement(row, number, lockClient);
    if (agreement && scope && await futureDeliveries.hasDelivery({ ...scope, cycleNumber: number }, { client: lockClient })) {
      fail('customer_retention_delivery_conflict', 'A retained discount and a separately accepted delivery total need a combined quote and consent before this cycle can charge.', 409);
    }
    const delivery = scope ? await futureDeliveries.prepareCycle({ ...scope, cycleId: next.id, cycleNumber: number }, { client: lockClient }) : null;
    const cycleInput = delivery?.input ?? { ...saved.input, requestId: next.id };
    if (row.terms.discountBasisPoints > 0 && typeof shopperCheckout.createWithOffer !== 'function') { await markReview(row, 'renewal_terms_changed'); return projection(await load(row.id)); }
    const retained = agreement ? await retention.createCycleCheckout(row, next, cycleInput) : null;
    // An accepted agreement may never degrade to an ordinary cart, including
    // when an injected runtime returns null or a different cycle adjustment.
    if (agreement && (!retained?.created?.id || !same(retained.adjustment, agreement))) conflict();
    const selectedOffer = row.terms.discountBasisPoints > 0 ? { offerId: row.offer_id, offerVersion: row.offer_version } : null;
    const created = retained?.created ?? (delivery
      ? await shopperCheckout.createForSubscription(row.store_id, cycleInput, { offer: selectedOffer, delivery: delivery.fulfillment })
      : selectedOffer ? await shopperCheckout.createWithOffer(row.store_id, cycleInput, selectedOffer)
        : typeof shopperCheckout.createForSubscription === 'function' ? await shopperCheckout.createForSubscription(row.store_id,cycleInput)
          : await shopperCheckout.create(row.store_id, cycleInput));
    if (delivery) await futureDeliveries.bindCycleCheckout({ ...scope, cycleId: next.id, checkoutId: created.id }, { client: lockClient });
    await storeAuthority.withStore(row.store_id, async context => {
      const buyer = await renewalBuyer(row, context.binding.expiresAt);
      assertBinding(context, row); await (firstTrialCharge ? savedMethod : method)({ ...row, setup_intent_id: buyer.setupIntentId,
        payment_method_id: buyer.paymentMethodId }, context.binding.expiresAt); await ledgerBinding(row);
      if (!samePermanent(context.binding, saved.binding)) conflict();
      // Durable cycle UUID is also the cart request ID; a crash never creates a
      // changed replacement cart under a fresh request ID.
      if (next.checkout_id && next.checkout_id !== created.id) conflict();
      if (!next.checkout_id) {
        await pool.query('UPDATE mulch_customer_subscription_cycles SET checkout_id=$2,updated_at=clock_timestamp() WHERE id=$1 AND checkout_id IS NULL', [next.id, created.id]);
        next = { ...next, checkout_id: created.id };
      }
      const found = await checkout(created.id);
      if (retained) retention.assertCheckout(row, next, found.row, found.snapshot, retained.adjustment);
      else if (row.terms.discountBasisPoints > 0) {
        const p = found.snapshot.config?.offerPricing;
        if (!p || p.kind !== 'subscription-rule' || p.offerId !== row.offer_id || p.offerVersion !== row.offer_version
          || p.productId !== row.terms.shopifyProductId || p.basisPoints !== row.terms.discountBasisPoints
          || !sameHash(hash({ config: p.resourceConfig, version: p.offerVersion }), row.terms.offerHash)
          || p.goodsMinor !== row.terms.goodsMinor || p.discountMinor !== row.terms.discountMinor) conflict();
      }
      const expected = retained?.adjustment.pricing ?? delivery?.expectedPrices ?? row.terms;
      if (found.row.account_id !== row.account_id || found.row.product_id !== row.product_id || found.row.shop_id !== row.shop_id
        || found.row.owner_id !== row.owner_id || !same(found.snapshot.input.items, saved.input.items) || !samePermanent(found.snapshot.binding, saved.binding)
        || !same(found.snapshot.input.billing, saved.input.billing) || !same(found.snapshot.input.shippingAddress, delivery?.shippingAddress ?? saved.input.shippingAddress)
        || ['priceMinor', 'grossMinor', 'taxMinor'].some(k => found.snapshot.cart[k] !== expected[k])
        || found.snapshot.shippingMinor !== expected.shippingMinor || found.snapshot.cart.overrideTaxType !== row.terms.taxMode) {
        await markReview(row, 'renewal_terms_changed'); return;
      }
      const intent = { credential: { memberId: buyer.memberId, paymentMethodId: buyer.paymentMethodId, offSession: true },
        subscriptionBuyer: buyer,
        orderReference: `mulch-checkout:${created.id}`, priceMinor: found.snapshot.cart.priceMinor,
        expectedGrossMinor: found.snapshot.cart.grossMinor, expectedTaxMinor: found.snapshot.cart.taxMinor,
        taxTreatment: found.snapshot.cart.overrideTaxType, billingAddress: found.snapshot.cart.billingAddress,
        shippingAddress: found.snapshot.cart.shippingAddress };
      const commandHash = snapshotMac(settings.PAYLOAD_ENCRYPTION_KEY, 'engine-command', intent);
      if (found.row.command_hash && found.row.command_hash !== commandHash) conflict();
      const oldAttempt = await attempt(found.row);
      if (oldAttempt) conflict(); // A different entrypoint must never take over this cycle.
      const guards = { buyer, retained, savedCycle: next, firstTrialCharge };
      await currentRenewal(context, row, found.row, found.snapshot, guards);
      const sealed = vault.seal(intent, `mulch-shopper-command:${created.id}`);
      await transaction(async client => {
        const current = (await client.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1 FOR UPDATE', [row.id])).rows[0];
        if (!['active', 'trialing'].includes(current.state) || current.canceled_at) conflict();
        await client.query('UPDATE mulch_shopper_checkouts SET engine_input_ciphertext=$2,command_hash=$3,updated_at=clock_timestamp() WHERE id=$1 AND command_hash IS NULL',
          [created.id, sealed, commandHash]);
        await client.query("UPDATE mulch_customer_subscription_cycles SET submission_started_at=clock_timestamp(),state='submitting',updated_at=clock_timestamp() WHERE id=$1 AND submission_started_at IS NULL", [next.id]);
        await client.query("UPDATE mulch_customer_subscriptions SET current_cycle=$2,state=CASE WHEN state='trialing' THEN 'active' ELSE state END,updated_at=clock_timestamp() WHERE id=$1", [row.id, number]);
      });
      found.row = { ...found.row, command_hash: commandHash, engine_input_ciphertext: sealed };
      const guarded = {
        quote: async (body, key) => { await currentRenewal(context, row, found.row, found.snapshot, { ...guards, readCatalog: false }); const value = await provider.quote(body, key); await currentRenewal(context, row, found.row, found.snapshot, { ...guards, readCatalog: false }); return value; },
        createPayment: async (body, key) => { await currentRenewal(context, row, found.row, found.snapshot,
          {...guards,attemptId:body.metadata?.mulch_attempt_id}); pin(); return provider.createPayment(body, key); },
        payment: async id => verifiedBuyer(await provider.payment(id), row, found.row, id), applicationFee: id => provider.applicationFee(id)
      };
      const adapter = new CustomerSubscriptionPaymentAdapter({ provider: guarded, env: { PUBLIC_APP_ORIGIN: settings.APP_ORIGIN } });
      try { await new FeeEngine({ repository, adapter, vault,paymentOperation:retained ? 'retention' : 'subscription',
        paymentBinding:{ownerId:row.owner_id,shopId:row.shop_id,shopDomain:row.shop_domain,parentAccountId:MERCHANT_WHOP_PARENT,
          accountId:row.account_id,productId:row.product_id,reviewId:found.row.review_id,
          shippingResourceId:found.snapshot.review.shipping_resource_id ?? null,shippingVersion:found.snapshot.review.shipping_version ?? null}
      }).charge(row.store_id, `mulch-checkout-${created.id}`, intent, { requestHash: commandHash }); }
      catch { await pool.query("UPDATE mulch_customer_subscription_cycles SET state='unknown',updated_at=clock_timestamp() WHERE id=$1 AND state='submitting'", [next.id]); }
    });
    const latest = await load(row.id);
    if (latest.state === 'review') return projection(latest);
    return reconcileCycle(latest, await cycle(latest, number), lockClient);
  }
  async function readForCustomer(req, id) {
    await requireReady(); const original = await load(id); route(original); await customer(req, original);
    return lock(id, async lockClient => {
      const row = await load(id); route(row); await customer(req, row);
      const current = await cycle(row);
      // GET may finish ONLY the already-submitted current original. Never run a
      // renewal processor, create a next cycle/checkout or initiate collection.
      return current.submission_started_at ? reconcileCycle(row, current, lockClient) : projection(row);
    });
  }
  async function changeForCustomer(req, id, input, action) {
    object(input, ['confirmed'], ['confirmed']); if (input.confirmed !== true) fail('customer_subscription_consent_required', 'Explicitly confirm stopping future renewal charges.', 400);
    await requireReady(); const initial = await load(id); route(initial); await customer(req, initial);
    return lock(id, async () => {
      const row = await load(id); await customer(req, row);
      if (['canceled', 'failed', 'review'].includes(row.state)) return projection(row);
      if (row.state === 'canceling' || row.canceled_at) {
        if (action === 'pause') fail('customer_subscription_cancellation_pending', 'Cancellation is already requested; pausing cannot reverse it.', 409);
        return projection(row);
      }
      if (action === 'cancel' ? row.terms.cancelFutureRenewals !== true : row.terms.pauseFutureRenewals !== true) {
        fail('customer_subscription_action_unsupported', 'The accepted subscription terms do not permit this action.', 409);
      }
      const pending = (await pool.query("SELECT id FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND submission_started_at IS NOT NULL AND state IN ('submitting','pending','unknown') LIMIT 1", [id])).rows.length > 0;
      const state = action === 'pause' ? 'paused' : pending ? 'canceling' : 'canceled';
      await pool.query('UPDATE mulch_customer_subscriptions SET state=$2,next_renewal_at=NULL,canceled_at=CASE WHEN $3 THEN COALESCE(canceled_at,clock_timestamp()) ELSE canceled_at END,updated_at=clock_timestamp() WHERE id=$1', [id, state, action === 'cancel']);
      return projection(await load(id)); // No refunds, retries, native membership resumes or payment-method replacement.
    });
  }
  /** Trusted parent signed-payment receipt hook, NOT a public HTTP webhook.
   * Parent verifies signature, version and immutable receipt before invocation.
   * IDs are notification hints only: fresh provider truth is checked BEFORE an
   * ambiguous ledger command can bind the payment. No fee/order follows an event
   * amount or event success flag. Existing completion jobs are never mutated here.
   */
  async function paymentEvent(event) {
    await requireReady();
    if (!event || !['payment.succeeded', 'payment.failed'].includes(event.type) || !prefix(event.paymentId, 'pay') || !prefix(event.accountId, 'biz')) conflict();
    const rows = (await pool.query(`SELECT s.id,c.id AS cycle_id,c.checkout_id FROM mulch_customer_subscriptions s
      JOIN mulch_customer_subscription_cycles c ON c.subscription_id=s.id
      JOIN mulch_fee_attempts a ON a.command_key='mulch-checkout-' || c.checkout_id::text AND a.store_id=s.store_id::text
      WHERE s.account_id=$1 AND (a.payment_id=$2 OR a.id=$3::uuid)`, [event.accountId, event.paymentId, event.attemptId ? uuid(event.attemptId) : null])).rows;
    if (!rows.length) return { ignored: true }; if (rows.length !== 1) conflict();
    return lock(rows[0].id, async lockClient => {
      const row = await load(rows[0].id), savedCycle = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1', [rows[0].cycle_id])).rows[0];
      route(row); await ledgerBinding(row);
      const found = await checkout(savedCycle.checkout_id), saved = await attempt(found.row);
      if (!saved || !saved.first_submit_at || (saved.payment_id && saved.payment_id !== event.paymentId)
        || (event.storeId && event.storeId !== row.store_id)) conflict();
      await paymentReadiness.assertReserved(found.row, saved, found.snapshot,
        found.snapshot.config?.offerPricing?.retentionAgreementId ? 'retention' : 'subscription');
      pin(); const payment = await verifiedBuyer(await provider.payment(event.paymentId), row, found.row, event.paymentId);
      const proof = new WhopPaymentAdapter({ provider }).normalizePayment(payment);
      if (proof.id !== event.paymentId || proof.accountId !== row.account_id || proof.quoteId !== saved.quote_id
        || proof.attemptId !== saved.id || proof.storeId !== row.store_id) conflict();
      if (!saved.payment_id) await repository.submitted(saved.id, event.paymentId);
      await completion.enqueueCheckout(found.row.id);
      return reconcileCycle(row, savedCycle, lockClient);
    });
  }
  async function processSubscription(id) {
    await requireReady(); uuid(id);
    return lock(id, async lockClient => {
      const row = await load(id), current = await cycle(row);
      try {
        if (current.submission_started_at && !['paid', 'failed', 'review'].includes(current.state)) return await reconcileCycle(row, current, lockClient);
        if (['active', 'trialing'].includes(row.state)) return await renewLocked(row, lockClient);
        return projection(row);
      } catch (error) {
        if (error instanceof AppError || error instanceof FeeError) await markReview(row, 'renewal_authority_unavailable');
        // Never expose raw SQL/provider details, release a fee slot or retry a charge.
        return { id, state: 'blocked', issue: 'renewal_authority_unavailable', nativeVerified: false };
      }
    });
  }
  async function run() {
    if (stopped || !(await ready())) return 0;
    vault ??= new Vault(settings.PAYLOAD_ENCRYPTION_KEY);
    const rows = (await pool.query(`SELECT DISTINCT s.id FROM mulch_customer_subscriptions s
      LEFT JOIN mulch_customer_subscription_cycles c ON c.subscription_id=s.id
      WHERE (s.state IN ('active','trialing') AND s.next_renewal_at<=clock_timestamp())
        OR (c.state IN ('submitting','pending','unknown') AND c.next_check_at<=clock_timestamp() AND c.reconcile_count<$1)
      ORDER BY s.id LIMIT $2`, [MAX_READS, BATCH])).rows;
    let count = 0; for (const row of rows) { try { await processSubscription(row.id); count++; } catch {} } return count;
  }
  function drain() { if (busy) return busy; busy = run().catch(() => 0).finally(() => { busy = null; }); return busy; }
  function startWorker() { if (!configured) return false; stopped = false; if (!timer) { timer = setInterval(() => { void drain(); }, 30000); timer.unref?.(); } void drain(); return true; }
  async function stopWorker() { stopped = true; if (timer) clearInterval(timer); timer = null; if (busy) await busy; }
  async function status(row) {
    if (row) { const latest = await models.storeRow(row.owner_id, row.id); premium(latest.plan); if (latest.shop_domain !== row.shop_domain) conflict(); }
    const installed = await customerSubscriptionsSchemaReady(pool);
    const items = installed && row ? (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE store_id=$1 ORDER BY created_at DESC,id LIMIT 100', [row.id])).rows.map(projection) : [];
    return { sourceImplemented: true, configured, schemaReady: installed, nativeVerified: false,
      collectionMode: 'mulch-controlled-saved-method', automaticWhopMembershipsSupported: false,
      feePolicy: POLICY_VERSION, failedPaymentRetries: false, trialsImplemented: true,
      discountCheckoutContractReady: typeof shopperCheckout?.createWithOffer === 'function',
      futureDeliveryOverridesSupported: deliveryEnabled(), futureDeliveryOverrideReason: deliveryEnabled() ? null : 'concrete_delivery_execution_unavailable',
      cardReplacementImplemented: paymentMethods?.configured === true, retainedRenewalDiscountsImplemented: retention?.configured === true,
      supportedQuantity: { min: 1, max: 20 }, mixedCartsSupported: false, items,
      message: 'Controlled saved-card subscriptions use the shared exact-money fee engine per payment. Native automatic renewal variants cannot guarantee dynamic earned fees. Live activation and customer authentication remain independently required.' };
  }
  async function handle(req, res, url, context = {}) {
    const publication = /^\/api\/stores\/([^/]+)\/customer-subscriptions\/offers\/([^/]+)\/(publish|unpublish)$/.exec(url.pathname);
    const merchant = /^\/api\/stores\/([^/]+)\/customer-subscriptions(?:\/([^/]+))?$/.exec(url.pathname);
    if (!publication && !merchant && !matchesCustomerSubscriptionsPublic(url.pathname)) return false;
    if (url.search) fail('invalid_input', 'Subscription routes accept no query parameters.', 400);
    try {
      if (publication) {
        if (req.method !== 'POST' || !context.row || context.row.id !== publication[1] || context.session?.user?.id !== context.row.owner_id) notFound();
        send(res, 200, await publishOffer(context.session, context.row, publication[2], publication[3], await readBody(req))); return true;
      }
      const offersPath = /^\/api\/customer-subscriptions\/checkouts\/([^/]+)\/offers$/.exec(url.pathname);
      if (offersPath && req.method === 'GET') { send(res, 200, await publishedOffers(offersPath[1], req.headers['x-mulch-checkout-token'])); return true; }
      if (merchant) {
        uuid(merchant[1]);
        if (req.method !== 'GET' || !context.row || context.row.id !== merchant[1] || context.session?.user?.id !== context.row.owner_id) notFound();
        if (!merchant[2]) send(res, 200, await status(context.row));
        else {
          premium((await models.storeRow(context.row.owner_id, context.row.id)).plan); await requireReady();
          const row = await load(merchant[2]); if (row.store_id !== context.row.id) notFound(); send(res, 200, projection(row));
        }
        return true;
      }
      await requireReady();
      const mutation = req.method !== 'GET';
      if (mutation && (req.headers.origin !== settings.APP_ORIGIN || !/^https:\/\//.test(settings.APP_ORIGIN || ''))) {
        fail('origin_required', 'Use the configured customer application origin.', 403);
      }
      await shopperCheckout.rateLimit(`peer:${req.socket?.remoteAddress || 'unknown'}:customer-subscriptions`, mutation ? 30 : 120, 60);
      const storeOffer = /^\/api\/customer-subscriptions\/stores\/([^/]+)\/offers\/([^/]+)(?:\/(checkouts))?$/.exec(url.pathname);
      if (storeOffer) {
        if (!storeOffer[3] && req.method === 'GET') { send(res, 200, await publishedStoreOffer(storeOffer[1], storeOffer[2])); return true; }
        if (storeOffer[3] === 'checkouts' && req.method === 'POST') { send(res, 201, await createStoreOfferCheckout(storeOffer[1], storeOffer[2], await readBody(req))); return true; }
        notFound();
      }
      const enrollmentRead = /^\/api\/customer-subscriptions\/checkouts\/([^/]+)\/offers\/([^/]+)\/enrollments\/([^/]+)$/.exec(url.pathname);
      if (enrollmentRead && req.method === 'GET') {
        // Rate-limit bookkeeping remains required; this lookup never creates an
        // enrollment, changes its payment method or submits/reconciles a charge.
        send(res, 200, await readEnrollmentForCustomer(req, enrollmentRead[1], enrollmentRead[2], enrollmentRead[3])); return true;
      }
      const terms = /^\/api\/customer-subscriptions\/checkouts\/([^/]+)\/offers\/([^/]+)$/.exec(url.pathname);
      if (terms && req.method === 'GET') { const value = await offerTerms(terms[1], terms[2], req.headers['x-mulch-checkout-token']); await customer(req, value.row); send(res, 200, { terms: value.terms, termsHash: value.termsHash }); return true; }
      if (terms && req.method === 'POST') { send(res, 201, await createOfferCheckout(terms[1], terms[2], req.headers['x-mulch-checkout-token'], await readBody(req))); return true; }
      if (url.pathname === '/api/customer-subscriptions/enrollments' && req.method === 'POST') { send(res, 201, await enroll(req, await readBody(req))); return true; }
      const match = /^\/api\/customer-subscriptions\/([^/]+)(?:\/(start|cancel|pause))?$/.exec(url.pathname); if (!match) notFound();
      uuid(match[1]); await shopperCheckout.rateLimit(`customer-subscription:${match[1]}`, mutation ? 10 : 60, 60);
      let result;
      if (!match[2] && req.method === 'GET') result = await readForCustomer(req, match[1]);
      else if (match[2] === 'start' && req.method === 'POST') result = await start(req, match[1], await readBody(req));
      else if (['cancel', 'pause'].includes(match[2]) && req.method === 'POST') result = await changeForCustomer(req, match[1], await readBody(req), match[2]);
      else notFound();
      send(res, 200, result); return true;
    } catch (error) {
      if (error instanceof FeeError) fail('customer_subscription_payment_unavailable', 'The original subscription payment requires verification. No replacement charge was submitted.', error.status || 503);
      if (error instanceof AppError) throw error;
      unavailable();
    }
  }
  return Object.freeze({ configured, publishedOffers, publishedStoreOffer, publishOffer, createOfferCheckout, createStoreOfferCheckout, handle, matchesPublic: matchesCustomerSubscriptionsPublic, status, ready,
    readForCustomer, cancelForCustomer: (req, id, input) => changeForCustomer(req, id, input, 'cancel'),
    pauseForCustomer: (req, id, input) => changeForCustomer(req, id, input, 'pause'),
    paymentEvent, processSubscription, drain, startWorker, stopWorker });
}
export default createCustomerSubscriptions;

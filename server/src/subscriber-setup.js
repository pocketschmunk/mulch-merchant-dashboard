import { AppError, fail, integer, object, text, uuid } from './security.js';
import { premium, validateConfig } from './validation.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';

const PERIODS = Object.freeze({ weekly: 7, monthly: 30, quarterly: 90 });
const PRODUCT_GID = /^gid:\/\/shopify\/Product\/[1-9][0-9]{0,19}$/;
const SHOP_GID = /^gid:\/\/shopify\/Shop\/[1-9][0-9]{0,19}$/;
const WHOP_STATES = new Set(['unconfigured', 'unconnected', 'provisioning', 'verification_pending', 'verified', 'stale', 'blocked']);
const MESSAGE = 'Subscriber setup saves drafts only; it does not enroll or charge customers. Publish an exact version through Customer operations. The controlled saved-card runtime supports no-charge trials and reviewed offer pricing; live financial gates remain independently disabled until approved. No automatic Whop membership is created.';
const PRICE_FIELDS = ['priceMinor', 'currency', 'taxMode'];

/** Pure USD preview, not a tax quote, publication or live collection approval. */
export function subscriberPreview(config) {
  const normalized = validateConfig('subscription-rule', config, 'premium');
  if (!PRICE_FIELDS.every(key => Object.hasOwn(normalized, key))) fail('invalid_input', 'Add an explicit USD price and tax mode before previewing this legacy offer.');
  const [whole, fraction = ''] = String(normalized.discountPercent).split('.');
  const basisPoints = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  const renewalMinor = (BigInt(normalized.priceMinor) - (BigInt(normalized.priceMinor) * basisPoints + 5000n) / 10000n).toString();
  return {
    currency: 'usd', basePriceMinor: normalized.priceMinor, renewalPriceMinor: renewalMinor,
    firstChargeMinor: renewalMinor, billingPeriodDays: PERIODS[normalized.cadence], taxMode: normalized.taxMode,
    additionalInitialChargeMinor: '0', trialDays: normalized.trialDays, cancelAtPeriodEnd: true,
    selfServiceRefunds: false, whopPlanId: null, canEnroll: false
  };
}

function productChoices(snapshot) {
  if (!Array.isArray(snapshot?.items)) return [];
  const seen = new Set();
  return snapshot.items.flatMap(item => {
    if (!item || typeof item.id !== 'string' || !PRODUCT_GID.test(item.id) || seen.has(item.id)
      || item.status !== 'ACTIVE' || item.source !== 'shopify-read-only'
      || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 300
      || /[\u0000-\u001f\u007f]/.test(item.title)) return [];
    seen.add(item.id);
    return [{ id: item.id, title: item.title, status: 'ACTIVE' }];
  });
}

function offerStatus(item, products) {
  const issues = [];
  if (!PRICE_FIELDS.every(key => Object.hasOwn(item.config || {}, key))) issues.push('Add an explicit USD price and tax mode to this legacy offer.');
  if (!products.some(product => product.id === item.config?.productId)) issues.push('Select an ACTIVE product from this store’s current Shopify read-only snapshot.');
  let preview = null;
  try {
    // Only config validation is caught: paid, authentication and adapter errors
    // are never converted into a misleading successful setup response.
    const candidate = subscriberPreview(item.config);
    if (!issues.length) preview = candidate;
  } catch (error) {
    if (!(error instanceof AppError) || !['invalid_input', 'unknown_field'].includes(error.code)) throw error;
    if (!issues.includes(error.message)) issues.push(error.message);
  }
  return { item, preview, issues };
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

/** Existing Models/DB-only adapters only; no provider, credentials or native IO. */
export function createSubscriberSetup({ models, shopify, merchantOnboarding } = {}) {
  if (!models?.storeRow || !models?.resources || !models?.saveResource
    || !shopify?.status || !shopify?.products || !merchantOnboarding?.status) {
    throw new TypeError('Paid-owned Models, Shopify snapshots and merchant onboarding status are required.');
  }
  async function paid(row) {
    uuid(row?.id); uuid(row?.owner_id);
    const current = await models.storeRow(row.owner_id, row.id);
    if (!current || current.id !== row.id || current.owner_id !== row.owner_id) fail('not_found', 'The current paid-owned store was not found.', 404);
    premium(current.plan);
    if (current.shop_domain !== row.shop_domain) fail('subscriber_setup_binding_changed', 'The store domain changed. Reload subscriber setup.', 409);
    return current;
  }
  async function snapshot(row) {
    const current = await paid(row);
    const connection = await shopify.status(current);
    let connected = connection?.connected === true && connection.shopDomain === current.shop_domain;
    let sync = connection?.sync;
    let products = [];
    if (connected) {
      const owned = await paid(row);
      const saved = await shopify.products(owned);
      if (saved?.connected === false || (saved?.shopDomain !== undefined && saved.shopDomain !== owned.shop_domain)) connected = false;
      else {
        products = productChoices(saved);
        if (saved?.sync) sync = saved.sync;
      }
    }
    return { products, shopify: { connected, shopDomain: current.shop_domain,
      lastSyncedAt: timestamp(sync?.lastSyncedAt), truncated: sync?.truncated === true } };
  }
  async function status(row) {
    const saved = await snapshot(row);
    const current = await paid(row);
    const onboarding = await merchantOnboarding.status(current);
    const state = WHOP_STATES.has(onboarding?.state) ? onboarding.state : 'unconnected';
    const accountCreated = onboarding?.accountCreated === true;
    const whop = { accountCreated, verificationApproved: accountCreated && state === 'verified' && onboarding?.verificationApproved === true,
      state, readyForSubscriptions: false };
    const owned = await paid(row);
    const items = await models.resources(owned, 'subscription-rule');
    await paid(row);
    return { storeId: owned.id, currency: 'usd', shopify: saved.shopify, products: saved.products, whop,
      offers: items.map(item => offerStatus(item, saved.products)), liveEnrollment: false, message: MESSAGE };
  }
  async function save(session, row, input, resourceId = null) {
    if (!session?.user?.id || session.user.id !== row?.owner_id) fail('unauthenticated', 'Sign in to the current store owner’s verified session.', 401);
    uuid(session.user.id);
    const current = await paid(row);
    const keys = resourceId ? ['title', 'config', 'version'] : ['title', 'config'];
    object(input, keys, keys);
    const title = text(input.title, 'Title', 100);
    if (resourceId) { uuid(resourceId); integer(input.version, 'Version', 1, 2147483646); }
    const config = validateConfig('subscription-rule', input.config, current.plan);
    subscriberPreview(config); // Complete price group; trials defer the first real charge.
    const saved = await snapshot(row);
    if (!saved.shopify.connected || !saved.products.some(product => product.id === config.productId)) {
      fail('subscriber_product_unavailable', 'Select an ACTIVE product from this store’s current Shopify read-only snapshot.', 409);
    }
    const owned = await paid(row);
    // Models owns the atomic paid/version/product-reference checks on every
    // resource route. Passing only validated Resource fields cannot select a
    // Whop account, product, plan, fee override or enrollment behavior.
    return models.saveResource(session.user, owned.id, 'subscription-rule',
      { title, config, ...(resourceId ? { version: input.version } : {}) }, resourceId);
  }
  return Object.freeze({ status, save });
}

/**
 * Internal, inert future-integration recipe, never exposed through setup.save.
 * The supplied 2026-12-04-2 Variants contract describes the first recurring
 * payment as initial_price + renewal_price; initial_price is EXTRA, not the
 * total first charge. Static application fees apply to future payments too,
 * so this recipe cannot verify the required earned renewal-fee behavior.
 * https://docs.whop.com/api-reference/variants/create-variant.md
 * No native request, provider-version change, provisioning or activation occurs.
 * productVerified means the future integration verified this native product
 * belongs to this exact child account and the same Shopify Product GID.
 */
export function compileSubscriberVariant({ resource, store, binding } = {}) {
  uuid(store?.id); uuid(store?.owner_id); uuid(resource?.id);
  premium(store?.plan);
  if (resource?.kind !== 'subscription-rule') fail('invalid_input', 'Only a subscription-rule Resource can compile a subscriber recipe.');
  integer(resource.version, 'Version', 1, 2147483647);
  if (resource.store_id !== store.id
    || !binding || binding.storeId !== store.id || binding.ownerId !== store.owner_id
    || typeof store.shop_domain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(store.shop_domain)
    || binding.shopDomain !== store.shop_domain || typeof binding.shopId !== 'string' || !SHOP_GID.test(binding.shopId)
    || (store.shop_id !== undefined && binding.shopId !== store.shop_id)
    || binding.parentAccountId !== MERCHANT_WHOP_PARENT
    || typeof binding.accountId !== 'string' || !/^biz_[A-Za-z0-9]{1,100}$/.test(binding.accountId)
    || binding.accountId === MERCHANT_WHOP_PARENT || binding.productVerified !== true
    || typeof binding.productId !== 'string' || !/^prod_[A-Za-z0-9]{1,100}$/.test(binding.productId)
    || binding.sameShopifyProductId !== resource.config?.productId) {
    fail('subscriber_binding_invalid', 'An internally verified exact store, owner, Shopify shop and child-account product binding is required.', 409);
  }
  const preview = subscriberPreview(resource.config);
  if (preview.trialDays > 0) fail('subscriber_native_trial_unsupported', 'Trials use the controlled per-cycle runtime, not this inert static native variant recipe.', 409);
  // The native API accepts major-unit numbers. The bounded integer-cent price
  // is converted only at this inert serialization boundary, never for rounding.
  const body = { account_id: binding.accountId, product_id: binding.productId, billing_type: 'renewal',
    billing_period: preview.billingPeriodDays, initial_price: 0, renewal_price: Number(preview.renewalPriceMinor) / 100,
    currency: 'usd', override_tax_type: preview.taxMode, title: text(resource.config.name, 'Subscription name', 100).slice(0, 30),
    trial_period_days: 0, visibility: 'hidden', release_method: 'buy_now', allow_multiple_quantity: false,
    offer_cancel_discount: false,
    payment_method_configuration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false },
    metadata: { mulch_store_id: store.id, mulch_resource_id: resource.id, mulch_resource_version: String(resource.version), shopify_product_id: resource.config.productId } };
  return { body, idempotencyKey: `mulch-subscriber-variant-v1:${store.id}:${resource.id}:${resource.version}`,
    readyForPayments: false, requiresRenewalFeeVerification: true };
}

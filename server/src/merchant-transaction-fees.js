import { isDeepStrictEqual } from 'node:util';
import { FeeError, minor, POLICY_VERSION, TIERS } from '@mulch/merchant-fees/src/policy.js';
import { fail, object, uuid } from './security.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';

const LIVE_GATES = ['LIVE_PAYMENT_ACTIVATION_APPROVED', 'TAX_INCLUSIVE_SANDBOX_VERIFIED',
  'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE', 'BUYER_FEES_DISABLED_VERIFIED'];
const addressKeys = ['country', 'state', 'postal_code', 'city', 'line1', 'line2', 'name'];
const blocked = () => fail('transaction_fees_unavailable', 'Transaction fee collection requires the authoritative checkout and store-review adapters, dedicated payment credentials and separate live-payment approval.', 503);
const conflict = () => fail('transaction_fee_binding_conflict', 'The checkout or permanent merchant fee binding changed. Reconcile the original payment; do not create a replacement.', 409);
function address(value) {
  if (value === undefined) return;
  object(value, addressKeys, ['country', 'postal_code']);
  if (!/^[A-Z]{2}$/.test(value.country) || Object.values(value).some(item => typeof item !== 'string' || item.length > 250 || /[\p{Cc}\p{Cf}]/u.test(item))) {
    fail('transaction_checkout_invalid', 'An authoritative buyer tax location is required.', 409);
  }
}
export function transactionCheckout(value, row, binding, checkoutId, now = Date.now()) {
  // Copy before any await. Native checkout data stays private and is never logged.
  let serialized;
  try { serialized = JSON.stringify(value); } catch { conflict(); }
  if (!serialized || Buffer.byteLength(serialized) > 65536) conflict();
  const checkout = JSON.parse(serialized);
  object(checkout, ['id', 'storeId', 'ownerId', 'shopDomain', 'shopId', 'accountId', 'parentAccountId', 'currency',
    'priceMinor', 'grossMinor', 'taxMinor', 'overrideTaxType', 'productId', 'productVerified', 'taxVerified',
    'locationVerified', 'billingAddress', 'shippingAddress', 'expiresAt'],
  ['id', 'storeId', 'ownerId', 'shopDomain', 'shopId', 'accountId', 'parentAccountId', 'currency', 'priceMinor', 'grossMinor',
    'taxMinor', 'overrideTaxType', 'productId', 'productVerified', 'taxVerified', 'locationVerified', 'expiresAt']);
  if (checkout.id !== checkoutId || checkout.storeId !== row.id || checkout.ownerId !== row.owner_id
    || checkout.shopDomain !== binding.shopDomain || checkout.shopId !== binding.shopId
    || checkout.accountId !== binding.accountId || checkout.parentAccountId !== MERCHANT_WHOP_PARENT
    || checkout.currency !== 'usd' || !/^prod_[A-Za-z0-9]{1,100}$/.test(checkout.productId || '')
    || checkout.productVerified !== true || checkout.taxVerified !== true || checkout.locationVerified !== true
    || !['inclusive', 'exclusive'].includes(checkout.overrideTaxType)) conflict();
  const price = minor(checkout.priceMinor), gross = minor(checkout.grossMinor), tax = minor(checkout.taxMinor);
  if (price === 0n || gross === 0n || tax > gross || gross !== price + (checkout.overrideTaxType === 'exclusive' ? tax : 0n)) conflict();
  if (typeof checkout.expiresAt !== 'string' || !Number.isFinite(Date.parse(checkout.expiresAt)) || Date.parse(checkout.expiresAt) <= now) {
    fail('transaction_checkout_expired', 'The authoritative checkout expired. No new payment may be created.', 409);
  }
  address(checkout.billingAddress); address(checkout.shippingAddress);
  if (!checkout.billingAddress && !checkout.shippingAddress) fail('transaction_checkout_invalid', 'A verified buyer location is required.', 409);
  return checkout;
}
function verifiedReview(value, row, binding, checkout) {
  if (!value || value.approved !== true || value.storeId !== row.id || value.ownerId !== row.owner_id
    || value.shopId !== binding.shopId || value.accountId !== binding.accountId || value.productId !== checkout.productId
    || typeof value.reference !== 'string' || !/^[A-Za-z0-9:_-]{10,200}$/.test(value.reference)
    || typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= Date.now()) {
    fail('transaction_store_review_required', 'Current exact-store, account and product review evidence is required before collecting a transaction fee.', 409);
  }
}

/** Internal payment orchestration bridge, not a calculator or a readiness override.
 * Checkout/review are server adapters only; no production default fabricates them.
 * The public route accepts a checkout UUID and a confirmation token, never money,
 * account/product IDs, fee percentages, lifetime totals or readiness assertions.
 */
export function createMerchantTransactionFees({ pool, models, shopify, merchantOnboarding, checkout, review, env = {} }) {
  const fees = models.fees;
  const configured = env.MULCH_TRANSACTION_FEES_ENABLED === 'yes'
    && env.WHOP_ENVIRONMENT === 'production' && env.WHOP_PLATFORM_ACCOUNT_ID === MERCHANT_WHOP_PARENT
    && typeof env.WHOP_API_KEY === 'string' && env.WHOP_API_KEY.length > 0
    && env.WHOP_API_KEY !== env.MULCH_MERCHANT_WHOP_API_KEY && env.WHOP_API_KEY !== env.MULCH_BILLING_API_KEY
    && /^[a-fA-F0-9]{64}$/.test(env.PAYLOAD_ENCRYPTION_KEY || '') && !/^0{64}$/.test(env.PAYLOAD_ENCRYPTION_KEY)
    && LIVE_GATES.every(key => env[key] === 'true') && typeof checkout?.resolve === 'function'
    && typeof review?.verify === 'function' && typeof shopify?.withVerifiedOwnership === 'function'
    && typeof merchantOnboarding?.paymentBinding === 'function' && typeof fees?.paymentService === 'function';
  async function status(row) {
    const summary = await fees.summary(row.id);
    const ledger = Object.fromEntries(['lifetimeGrossMinor', 'earnedBasisPoints', 'expectedFeeMinor', 'collectedFeeMinor',
      'refundedMinor', 'unresolvedAttemptId', 'reviewRequired'].map(key => [key, summary[key]]));
    return { ...ledger, integrationImplemented: true, configured, readyForPayments: false, policyVersion: POLICY_VERSION,
      currency: 'usd', basis: 'customer_amount_including_tax_before_processing_fees', tiers: TIERS,
      wholeCrossingPayment: true, earnedRatesNeverIncrease: true, addedBuyerFeeMinor: '0',
      message: 'The fee payment bridge is implemented. Checkout, store review, dedicated payment configuration and native end-to-end proof remain required; this status does not activate payments.' };
  }
  async function reconcile(session, row, input) {
    object(input, ['attemptId'], ['attemptId']); uuid(input.attemptId);
    if (session?.user?.id !== row.owner_id) conflict();
    // Existing provider gates still apply. Recovery needs no expired cart, fresh
    // KYC or replacement confirmation token, and exposes no quote/POST method.
    if (env.MULCH_TRANSACTION_FEES_ENABLED !== 'yes' || env.WHOP_ENVIRONMENT !== 'production'
      || env.WHOP_PLATFORM_ACCOUNT_ID !== MERCHANT_WHOP_PARENT || !env.WHOP_API_KEY
      || env.WHOP_API_KEY === env.MULCH_MERCHANT_WHOP_API_KEY || env.WHOP_API_KEY === env.MULCH_BILLING_API_KEY) blocked();
    fees.provider.guard();
    const latest = await models.storeRow(row.owner_id, row.id);
    const attempt = await fees.repository.getAttempt(input.attemptId);
    if (attempt.store_id !== latest.id) conflict();
    const store = await fees.repository.getStore(latest.id);
    const saved = (await pool.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1 AND owner_id=$2', [latest.id, latest.owner_id])).rows[0];
    if (!saved || store.merchant_id !== latest.owner_id || store.shop_domain !== latest.shop_domain
      || saved.shop_domain !== latest.shop_domain || saved.parent_account_id !== MERCHANT_WHOP_PARENT
      || saved.external_id !== `mulch-store:${latest.id}` || !saved.account_id || saved.account_id !== store.account_id
      || saved.account_id === MERCHANT_WHOP_PARENT) conflict();
    return fees.service.reconcile(attempt.id);
  }
  async function charge(session, row, input) {
    object(input, ['checkoutId', 'confirmationToken'], ['checkoutId', 'confirmationToken']);
    uuid(input.checkoutId);
    if (typeof input.confirmationToken !== 'string' || !/^ctok_[A-Za-z0-9]{1,512}$/.test(input.confirmationToken)) {
      fail('invalid_input', 'A buyer confirmation token is required for this one-time payment.');
    }
    // Snapshot browser values; do not retain them in public status, logs or source.
    const checkoutId = input.checkoutId, token = input.confirmationToken;
    if (!configured) blocked();
    fees.paymentService(); // Validate actual provider config and Vault before I/O.
    return shopify.withVerifiedOwnership(session, row, async native => {
      const initial = await merchantOnboarding.paymentBinding(session, row, native);
      if (initial.storeId !== row.id || initial.ownerId !== row.owner_id || initial.parentAccountId !== MERCHANT_WHOP_PARENT
        || !/^biz_[A-Za-z0-9]{1,100}$/.test(initial.accountId) || initial.accountId === MERCHANT_WHOP_PARENT
        || initial.shopDomain !== row.shop_domain || initial.shopId !== native.shopId) conflict();
      const cart = transactionCheckout(await checkout.resolve(session, row, checkoutId), row, initial, checkoutId);
      async function current() {
        if (!Number.isFinite(native.deadline) || native.deadline <= Date.now()) conflict();
        const latest = await models.storeRow(row.owner_id, row.id);
        if (latest.id !== row.id || latest.owner_id !== row.owner_id || latest.shop_domain !== row.shop_domain || latest.consent !== true) conflict();
        const binding = await merchantOnboarding.paymentBinding(session, latest, native);
        // A refresh may extend freshness, but permanent identity must not change.
        for (const key of ['storeId', 'ownerId', 'shopDomain', 'shopId', 'parentAccountId', 'accountId', 'email', 'registeredCountry']) {
          if (binding[key] !== initial[key]) conflict();
        }
        if (binding.expiresAt <= Date.now()) conflict();
        const latestCart = transactionCheckout(await checkout.resolve(session, latest, checkoutId), latest, binding, checkoutId);
        if (!isDeepStrictEqual(latestCart, cart)) conflict();
        const reviewProof = await review.verify(latest, latestCart, binding);
        verifiedReview(reviewProof, latest, binding, latestCart);
        const reviewExpiry = Date.parse(reviewProof.expiresAt);
        const consent = await pool.query('SELECT id FROM mulch_app_consents WHERE store_id=$1 AND user_id=$2 AND policy_version=$3', [row.id, row.owner_id, POLICY_VERSION]);
        if (consent.rows.length !== 1) fail('transaction_fee_consent_required', 'Current tax-inclusive fee-policy consent is required.', 409);
        // All four facts can expire during the awaits above. Recheck immediately
        // before returning to the quote/POST caller, not after a native charge.
        if (!Number.isFinite(binding.expiresAt) || Math.min(native.deadline, binding.expiresAt,
          Date.parse(latestCart.expiresAt), reviewExpiry) <= Date.now()) conflict();
        return consent.rows[0].id;
      }
      const consentId = await current();
      await fees.repository.transaction(async client => {
        const latest = await models.storeRow(row.owner_id, row.id, client, true);
        if (latest.consent !== true) conflict();
        await client.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING`,
        [row.id, row.owner_id, initial.shopDomain, initial.email, initial.registeredCountry, initial.accountId, cart.productId]);
        const bound = (await client.query('SELECT * FROM mulch_fee_stores WHERE id=$1 FOR UPDATE', [row.id])).rows[0];
        if (!bound || bound.merchant_id !== row.owner_id || bound.shop_domain !== initial.shopDomain || bound.login_email !== initial.email
          || bound.country !== initial.registeredCountry || (bound.account_id && bound.account_id !== initial.accountId)
          || (bound.product_id && bound.product_id !== cart.productId) || bound.fee_review_required) conflict();
        if (!bound.pending_attempt_id) {
          const consent = await client.query('SELECT id FROM mulch_app_consents WHERE id=$1 AND store_id=$2 AND user_id=$3 AND policy_version=$4 FOR SHARE', [consentId, row.id, row.owner_id, POLICY_VERSION]);
          if (consent.rows.length !== 1 || native.deadline <= Date.now() || initial.expiresAt <= Date.now() || Date.parse(cart.expiresAt) <= Date.now()) conflict();
          await client.query(`UPDATE mulch_fee_stores SET account_id=$2,product_id=$3,access_verified=true,shopify_verified=true,
            store_review_approved=true,provider_verified=true,consent_reference=$4,consent_policy_version=$5,updated_at=clock_timestamp() WHERE id=$1`,
          [row.id, initial.accountId, cart.productId, String(consentId), POLICY_VERSION]);
          // Never reset lifetime volume, earned tier, review holds or pending slots.
        } else if (bound.account_id !== initial.accountId || bound.product_id !== cart.productId) conflict();
      });
      const provider = {
        quote: async (body, key) => { await current(); const result = await fees.provider.quote(body, key); await current(); return result; },
        createPayment: async (body, key) => { await current(); return fees.provider.createPayment(body, key); },
        payment: (id) => fees.provider.payment(id),
        applicationFee: (id) => fees.provider.applicationFee(id),
      };
      const service = fees.paymentService(provider);
      await current();
      // The stable checkout UUID defines both order and command identity. The
      // existing fee ledger serializes each store and owns uncertain retries.
      return service.charge(row.id, `mulch-checkout-${checkoutId}`, {
        order_reference: `mulch-checkout:${checkoutId}`, subtotal_minor: cart.priceMinor,
        expected_gross_minor: cart.grossMinor, expected_tax_minor: cart.taxMinor,
        override_tax_type: cart.overrideTaxType, confirmation_token: token,
        ...(cart.billingAddress ? { billing_address: cart.billingAddress } : {}),
        ...(cart.shippingAddress ? { shipping_address: cart.shippingAddress } : {}),
      });
    });
  }
  return Object.freeze({ configured, status, charge, reconcile });
}

export function transactionFeeError(error) {
  if (error instanceof FeeError) {
    fail(error.code, error.message, error.status);
  }
  throw error;
}

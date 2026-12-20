import { PREMIUM_KINDS } from './validation.js';

const NOT_READY = 'Live provider activation is unavailable; saved configuration and readiness flags do not enable live operations.';
const CHECKOUT_NOT_READY = 'Shopper checkout and paid Shopify order write-back are implemented. Live customer payments remain disabled pending first-merchant production acceptance; fulfillment remains in Shopify.';
const REVIEW_NOT_READY = 'The exact-store review workflow is implemented. Use Payments to inspect the current catalog, product, tax and shipping review; saved readiness or operator flags cannot approve a store.';
const REVIEW_APPROVED = 'A current saved exact-store product, tax, catalog and shipping review is approved. Use Payments to inspect the current review. Live customer payments remain disabled pending first-merchant production acceptance.';
export function capabilities(plan, store) {
  const data = {
    configuration: { available: true }, analytics: { available: true },
    'checkout-design': { available: true }, 'thank-you': { available: true }, offer: { available: true },
    discount: { available: true }, 'buy-link': { available: true }, survey: { available: true },
    experiment: { available: true }, general: { available: true }, shipping: { available: true }, integration: { available: true },
    checkoutActivation: { available: false, reason: CHECKOUT_NOT_READY }, livePayments: { available: false, reason: CHECKOUT_NOT_READY },
    shopifyConnection: store?.readiness?.shopify === 'verified'
      ? { available: true, reason: 'Provider ownership is verified for products and recent orders. Paid Shopify order write-back is implemented but remains separately gated; live customer payments are disabled.' }
      : { available: false, reason: 'Authorize Shopify ownership before syncing products and recent orders. Paid Shopify order write-back is implemented and requires its separate verified grant and payment gates.' },
    // Only publicStore's validated current saved review supplies the exact approved state.
    storeReview: store?.readiness?.storeReview === 'approved'
      ? { available: true, reason: REVIEW_APPROVED } : { available: false, reason: REVIEW_NOT_READY },
    pixelDelivery: { available: false, sourceImplemented: true, nativeVerified: false, reason: 'Consent-first tracking and advertising delivery adapters are implemented. Configure this store’s destinations and inspect accepted provider delivery; a draft or outbox record is not external conversion proof.' }, customerCheckout: { available: false, reason: CHECKOUT_NOT_READY },
    customerPortalRuntime: { available: false, sourceImplemented: true, nativeVerified: false, reason: 'Genuine customer sign-in and controlled subscription portal actions are implemented. Inspect the portal’s actual customer-specific capabilities; native subscription-action acceptance remains separate.' },
    renewalRuntime: { available: false, sourceImplemented: true, nativeVerified: false, reason: 'Controlled saved-method renewal processing and per-cycle fees are implemented. Financial gates and genuine customer consent remain required; test receipts are not native renewal proof.' },
    experimentRuntime: { available: false, sourceImplemented: true, nativeVerified: false, reason: 'Publication, buyer assignment, survey submission and verified payment outcomes are implemented. Live buyer conversion acceptance remains separate from publication.' },
    refunds: { available: false, sourceImplemented: true, nativeVerified: false, reason: 'Owner-issued refund reconciliation is implemented. Inspect the exact original payment and Shopify transaction; no customer self-refund or additional Whop refund is initiated.' },
    customDomainSsl: { available: false, sourceImplemented: true, nativeVerified: false, reason: 'Custom-domain ownership, DNS and TLS checks are implemented. A supplied hostname, exact-service provider setup and verified DNS/TLS are required before serving checkout on it.' },
    aiMcp: { available: false, sourceImplemented: true, nativeVerified: false, reason: 'Scoped read-only MCP tools and the AI provider adapter are implemented. Create a store-scoped MCP token in AI & MCP; production model configuration and external-client acceptance are separate checks.' }
  };
  for (const key of PREMIUM_KINDS) data[key] = plan === 'premium'
    ? { available: true } : { available: false, reason: 'An active paid Premium plan is required for this subscription configuration module.' };
  data.subscribers = plan === 'premium' ? { available: true } : { available: false, reason: 'An active paid Premium plan is required.' };
  data.subscriptions = plan === 'premium' ? { available: true } : { available: false, reason: 'An active paid Premium plan is required.' };
  return data;
}
export function setupChecks(store, fees, merchantStatus = null) {
  // The saved public status owns evidence freshness. Never infer verification
  // from a declaration, account mapping, portal return or provider message.
  const production = merchantStatus?.environment === 'production';
  const infrastructure = production && merchantStatus.configured === true && merchantStatus.ready === true;
  const state = merchantStatus?.state;
  const account = infrastructure && merchantStatus.accountCreated === true
    && ['verification_pending', 'verified', 'stale'].includes(state);
  const verified = account && state === 'verified' && merchantStatus.verificationApproved === true
    && merchantStatus.readyForPayments === false;
  const countryVerified = verified && typeof merchantStatus.registeredCountry === 'string'
    && /^[A-Z]{2}$/.test(merchantStatus.registeredCountry);
  const declaredCountry = typeof store.country === 'string' && /^[A-Z]{2}$/.test(store.country);
  let accountStatus = 'blocked';
  let accountDetail = 'Complete production Whop configuration and database schema readiness before connecting this store.';
  if (infrastructure) {
    if (state === 'blocked') accountDetail = 'Ask the operator to resolve the permanent merchant mapping. Do not replace, disconnect or reassign the account.';
    else if (account) {
      accountStatus = 'configured';
      accountDetail = 'A permanent Whop account is saved for this store. Account creation alone does not verify identity, country or customer payments.';
    } else if (state === 'provisioning' && merchantStatus.accountCreated === false) {
      accountStatus = 'configured';
      accountDetail = 'The permanent account request is retained. Use Connect in Payments to resume that same request; do not create a replacement.';
    } else if (state === 'unconnected' && merchantStatus.accountCreated === false) {
      accountStatus = 'missing';
      accountDetail = 'Use Connect in Payments to create a separate Whop account for this paid-owned Shopify store.';
    } else accountDetail = 'Saved account status is unavailable or inconsistent. Reload Payments and ask the operator to check the permanent mapping.';
  }
  const verificationDetail = verified
    ? 'Fresh saved Whop identity and registered-country approval is verified. Customer payments remain disabled; use Payments for an explicit verification refresh when needed.'
    : !infrastructure ? 'Complete production Whop configuration and database schema readiness before requesting verification.'
    : state === 'blocked' ? 'Ask the operator to resolve the blocked permanent mapping before requesting verification. Do not replace the account.'
    : account && state === 'stale' ? 'Saved verification is stale. Explicitly refresh verification in Payments; returning from Whop is not verification.'
    : account && state === 'verification_pending' ? 'Complete Whop identity, business and bank onboarding, then explicitly refresh verification in Payments.'
    : account ? 'Saved verification is incomplete or inconsistent. Explicitly refresh verification in Payments; customer payments remain disabled.'
    : 'Connect or resume this store’s permanent Whop account in Payments before requesting verification.';
  return [
    { id: 'plan', label: store.accessSource === 'complimentary' ? 'Complimentary Mulch plan' : 'Paid Mulch plan', status: 'verified', detail: store.accessSource === 'complimentary' ? 'Owner-approved complimentary Premium access for this store. No subscription payment or administrator privileges are claimed; normal transaction fees apply.' : store.accessSource === 'owner-admin' ? 'Owner-admin access is authorized for this store and checked on every request. This explicit exception does not attest to a paid membership.' : `An active paid ${store.plan === 'premium' ? 'Premium' : 'Standard'} membership is bound to this store; its proof is checked on every request.` },
    { id: 'shopify', label: 'Shopify ownership', status: store.readiness.shopify === 'verified' ? 'verified' : 'blocked', detail: store.readiness.shopify === 'verified' ? 'Provider shop identity and authorization are verified. Product/order snapshots are visible in Store & Shopify; implemented paid-order write-back requires its separate verified grant and payment gates.' : 'A saved shop domain is not ownership proof. Complete Shopify authorization from Store & Shopify.' },
    { id: 'country', label: 'Merchant country', status: countryVerified ? 'verified' : declaredCountry ? 'configured' : 'missing', detail: countryVerified ? 'Fresh saved Whop evidence confirms the merchant’s registered country. This does not enable customer payments.' : declaredCountry ? 'A country declaration is saved, not verified. Complete Whop onboarding and explicitly refresh identity and registered-country verification in Payments.' : 'Save a merchant country declaration, then complete Whop onboarding and explicitly refresh registered-country verification in Payments.' },
    { id: 'consent', label: 'Tax-inclusive fee consent', status: store.readiness.consent ? 'verified' : 'missing', detail: store.readiness.consent ? 'Current policy acceptance is durably recorded. This does not verify a payment connection.' : 'Accept the current 2.8% → 1.5% → 0.5% fee policy.' },
    { id: 'whop-onboarding', label: 'Whop infrastructure and schema', status: infrastructure ? 'configured' : 'blocked', detail: infrastructure ? 'Production merchant Whop configuration and database schema are ready for explicit onboarding. No customer payments are activated.' : production && merchantStatus.configured === true ? 'Ask the operator to complete merchant Whop database migrations and schema readiness before connecting this store.' : 'Ask the operator to enable and configure production merchant Whop onboarding. No account or customer payments are activated.' },
    { id: 'whop-account', label: 'Per-store Whop account', status: accountStatus, detail: accountDetail },
    { id: 'whop-verification', label: 'Fresh Whop identity and country verification', status: verified ? 'verified' : account && state === 'verification_pending' ? 'missing' : 'blocked', detail: verificationDetail },
    { id: 'payments', label: 'Connected merchant payments', status: 'blocked', detail: 'The payment and shared fee-service source are implemented. Live collection remains disabled pending first-merchant production acceptance; onboarding, store readiness flags and API-key/business-ID shortcuts cannot activate it.' },
    { id: 'review', label: 'Store review', status: store.readiness.storeReview === 'approved' ? 'verified' : 'blocked', detail: store.readiness.storeReview === 'approved' ? REVIEW_APPROVED : REVIEW_NOT_READY },
    { id: 'ledger', label: 'Fee reconciliation', status: fees.reviewRequired || fees.unresolvedAttemptId ? 'blocked' : 'configured', detail: fees.reviewRequired || fees.unresolvedAttemptId ? 'An existing fee-ledger command needs reconciliation; do not create a replacement charge.' : 'Fee policy is shared with the tested ledger. No live fee collection is implied.' },
    { id: 'runtime', label: 'Checkout and fulfillment runtime', status: 'blocked', detail: CHECKOUT_NOT_READY },
    { id: 'ai-mcp', label: 'AI & MCP', status: 'blocked', detail: 'Scoped read-only MCP tools, store-bound token management and an AI provider adapter are implemented. Open AI & MCP to inspect actual configuration; native client/model acceptance is not implied by source or tests.' }
  ];
}

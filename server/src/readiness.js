import { PREMIUM_KINDS } from './validation.js';

const NOT_READY = 'The external provider/deployment runtime is not implemented or verified; drafts do not enable live operations.';
export function capabilities(plan, store) {
  const data = {
    configuration: { available: true }, analytics: { available: true },
    'checkout-design': { available: true }, 'thank-you': { available: true }, offer: { available: true },
    discount: { available: true }, 'buy-link': { available: true }, survey: { available: true },
    experiment: { available: true }, general: { available: true }, shipping: { available: true }, integration: { available: true },
    checkoutActivation: { available: false, reason: NOT_READY }, livePayments: { available: false, reason: NOT_READY },
    shopifyConnection: store?.readiness?.shopify === 'verified'
      ? { available: true, reason: 'Provider ownership verified for read-only products and recent orders. Paid-order write-back and payment activation remain unavailable.' }
      : { available: false, reason: 'Authorize Shopify ownership before syncing read-only products and recent orders. Paid-order write-back is not implemented.' },
    storeReview: { available: false, reason: 'A verified review adapter is not configured.' },
    pixelDelivery: { available: false, reason: NOT_READY }, customerCheckout: { available: false, reason: NOT_READY },
    customerPortalRuntime: { available: false, reason: NOT_READY }, renewalRuntime: { available: false, reason: NOT_READY },
    recoveryRuntime: { available: false, reason: NOT_READY }, experimentRuntime: { available: false, reason: NOT_READY },
    refunds: { available: false, reason: NOT_READY }, customDomainSsl: { available: false, reason: NOT_READY },
    aiMcp: { available: false, reason: 'AI & MCP is an unverified settings destination; no AI capability, credential flow or entitlement has been defined.' }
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
    { id: 'plan', label: 'Paid Mulch plan', status: 'verified', detail: `An active paid ${store.plan === 'premium' ? 'Premium' : 'Standard'} membership is bound to this store; its proof is checked on every request.` },
    { id: 'shopify', label: 'Shopify ownership', status: store.readiness.shopify === 'verified' ? 'verified' : 'blocked', detail: store.readiness.shopify === 'verified' ? 'Provider shop identity and read-only authorization are verified. Product/order snapshots are visible in Store & Shopify; this does not verify payment processing or order write-back.' : 'A saved shop domain is not ownership proof. Complete Shopify authorization from Store & Shopify.' },
    { id: 'country', label: 'Merchant country', status: countryVerified ? 'verified' : declaredCountry ? 'configured' : 'missing', detail: countryVerified ? 'Fresh saved Whop evidence confirms the merchant’s registered country. This does not enable customer payments.' : declaredCountry ? 'A country declaration is saved, not verified. Complete Whop onboarding and explicitly refresh identity and registered-country verification in Payments.' : 'Save a merchant country declaration, then complete Whop onboarding and explicitly refresh registered-country verification in Payments.' },
    { id: 'consent', label: 'Tax-inclusive fee consent', status: store.readiness.consent ? 'verified' : 'missing', detail: store.readiness.consent ? 'Current policy acceptance is durably recorded. This does not verify a payment connection.' : 'Accept the current 2.8% → 1.5% → 0.5% fee policy.' },
    { id: 'whop-onboarding', label: 'Whop infrastructure and schema', status: infrastructure ? 'configured' : 'blocked', detail: infrastructure ? 'Production merchant Whop configuration and database schema are ready for explicit onboarding. No customer payments are activated.' : production && merchantStatus.configured === true ? 'Ask the operator to complete merchant Whop database migrations and schema readiness before connecting this store.' : 'Ask the operator to enable and configure production merchant Whop onboarding. No account or customer payments are activated.' },
    { id: 'whop-account', label: 'Per-store Whop account', status: accountStatus, detail: accountDetail },
    { id: 'whop-verification', label: 'Fresh Whop identity and country verification', status: verified ? 'verified' : account && state === 'verification_pending' ? 'missing' : 'blocked', detail: verificationDetail },
    { id: 'payments', label: 'Connected merchant payments', status: 'blocked', detail: 'Merchant onboarding and country verification do not enable customer payments. A separately verified payment, fee-service and checkout runtime is still required; no API-key/business-ID shortcut enables it.' },
    { id: 'review', label: 'Store review', status: 'blocked', detail: 'Verified store-review runtime is not configured. Saved/operator flags cannot approve a store.' },
    { id: 'ledger', label: 'Fee reconciliation', status: fees.reviewRequired || fees.unresolvedAttemptId ? 'blocked' : 'configured', detail: fees.reviewRequired || fees.unresolvedAttemptId ? 'An existing fee-ledger command needs reconciliation; do not create a replacement charge.' : 'Fee policy is shared with the tested ledger. No live fee collection is implied.' },
    { id: 'runtime', label: 'Checkout and fulfillment runtime', status: 'blocked', detail: NOT_READY },
    { id: 'ai-mcp', label: 'AI & MCP', status: 'blocked', detail: 'Unverified feature scope; no AI or MCP service is activated.' }
  ];
}

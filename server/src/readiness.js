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

const SANDBOX_SCOPE = 'Historical last-30-days sandbox USD fake-money proof only; not KYC, live activation, fulfillment, payouts, tax or discount verification. Refunds remain deferred.';
function sandboxProofChecks(store, sales) {
  // Only the internal owned report supplies proof, never settings or report items.
  // Its current implementation is restricted to this separate Shopify TEST shop.
  if (store.shopDomain !== 'mulch-integration-test.myshopify.com' || sales?.environment !== 'sandbox'
    || sales.currencyCode !== 'USD' || sales.period !== '30d') return [];
  const summary = sales.summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return [];
  const counts = ['capturedCount', 'testOrderCount', 'pendingCount', 'reviewCount'];
  const cents = ['capturedGrossMinor', 'expectedFeeMinor', 'collectedFeeMinor'];
  if (!counts.every(key => Number.isSafeInteger(summary[key]) && summary[key] >= 0)
    || !cents.every(key => typeof summary[key] === 'string' && /^(0|[1-9][0-9]*)$/.test(summary[key]))) return [];
  const { capturedCount, testOrderCount, pendingCount, reviewCount, expectedFeeMinor, collectedFeeMinor } = summary;
  if (!Number.isSafeInteger(capturedCount + pendingCount) || testOrderCount > capturedCount
    || reviewCount > capturedCount + pendingCount
    || (capturedCount === 0 && cents.some(key => summary[key] !== '0'))) return [];

  const partial = pendingCount > 0 ? ' Additional preparations remain pending; this is not proof that every attempt completed.' : '';
  const check = (id, label, status, detail) => ({ id, label, status, detail: `${detail} ${SANDBOX_SCOPE}` });
  if (reviewCount > 0) return [
    check('sandbox-capture', 'Sandbox payment capture', 'blocked', 'Sandbox history requires review; do not treat recorded captures as clean setup proof.'),
    check('sandbox-fees', 'Sandbox fee collection', 'blocked', 'Sandbox history requires reconciliation; requested fees are not collected-fee proof.'),
    check('sandbox-order', 'Sandbox Shopify TEST order', 'blocked', 'Sandbox history requires review; stored TEST-order claims are not clean setup proof or live write-back approval.'),
  ];
  const captured = capturedCount > 0;
  const prepared = captured || pendingCount > 0;
  const collected = captured && expectedFeeMinor !== '0' && collectedFeeMinor !== '0' && expectedFeeMinor === collectedFeeMinor;
  const mismatch = captured && collectedFeeMinor !== '0' && expectedFeeMinor !== collectedFeeMinor;
  return [
    check('sandbox-capture', 'Sandbox payment capture', captured ? 'verified' : prepared ? 'configured' : 'missing', captured
      ? `At least one owned sandbox payment capture is recorded.${partial}`
      : prepared ? 'Sandbox preparations are pending; no owned payment capture is recorded.' : 'No owned sandbox payment capture is recorded in the last 30 days.'),
    check('sandbox-fees', 'Sandbox fee collection', mismatch ? 'blocked' : collected ? 'verified' : prepared ? 'configured' : 'missing', mismatch
      ? 'Actual collected sandbox fees do not exactly match expected integer cents; reconciliation is required.'
      : collected ? `Positive actual collected sandbox fees exactly match expected integer cents for recorded captures.${partial}`
      : !captured ? 'No captured payment supports fee collection; a requested fee alone is not collected proof.'
      : expectedFeeMinor === '0' ? 'No positive expected sandbox fee is recorded; zero fees do not prove collection.'
      : 'Sandbox capture is recorded but actual fee collection is pending or missing; requested fees alone are not collected proof.'),
    check('sandbox-order', 'Sandbox Shopify TEST order', testOrderCount > 0 ? 'verified' : prepared ? 'configured' : 'missing', testOrderCount > 0
      ? `At least one separate sandbox Shopify TEST order has stored native proof; this is not live order write-back.${testOrderCount < capturedCount ? ' TEST-order proof is partial; other captured payments have no completed TEST order.' : ''}${partial}`
      : prepared ? 'Separate sandbox Shopify TEST-order proof is pending or missing; no completed TEST order is verified.' : 'No separate sandbox Shopify TEST-order proof is recorded in the last 30 days.'),
  ];
}

export function setupChecks(store, fees, sales) {
  return [
    { id: 'plan', label: 'Paid Mulch plan', status: 'verified', detail: `An active paid ${store.plan === 'premium' ? 'Premium' : 'Standard'} membership is bound to this store. The server enforces its current verification lease on each request; this is not a fresh provider call on every request.` },
    { id: 'shopify', label: 'Shopify ownership', status: store.readiness.shopify === 'verified' ? 'verified' : 'blocked', detail: store.readiness.shopify === 'verified' ? 'Provider shop identity and read-only authorization are verified. Product/order snapshots are visible in Store & Shopify; this does not verify payment processing or live order write-back. Separate sandbox TEST-order proof may be shown below.' : 'A saved shop domain is not ownership proof. Complete Shopify authorization from Store & Shopify.' },
    { id: 'country', label: 'Merchant country', status: 'configured', detail: store.paymentConnection?.environment === 'sandbox'
      ? 'Declared store country is separate from provider account configuration and verified business identity. Sandbox country matching is not KYC or live-payment approval.'
      : 'Country is saved; provider identity/country verification has not been implemented.' },
    { id: 'consent', label: 'Tax-inclusive fee consent', status: store.readiness.consent ? 'verified' : 'missing', detail: store.readiness.consent ? 'Current policy acceptance is durably recorded. This does not verify a payment connection.' : 'Accept the current 2.8% → 1.5% → 0.5% fee policy.' },
    { id: 'payments', label: 'Connected merchant payments', status: 'blocked', detail: store.paymentConnection?.environment === 'sandbox'
      ? 'Sandbox merchant-owned account mapping, identity verification and card capability are shown separately in Payments. Card-test eligibility is not live activation; payouts remain unavailable in sandbox.'
      : 'Merchant-owned per-store Whop onboarding remains blocked until verified upstream ownership/country evidence and fee-service configuration exist. No legacy API-key/business-ID shortcut.' },
    { id: 'review', label: 'Store review', status: 'blocked', detail: 'Verified store-review runtime is not configured. Saved/operator flags cannot approve a store.' },
    { id: 'ledger', label: 'Fee reconciliation', status: fees.reviewRequired || fees.unresolvedAttemptId ? 'blocked' : 'configured', detail: fees.reviewRequired || fees.unresolvedAttemptId ? 'An existing fee-ledger command needs reconciliation; do not create a replacement charge.' : 'Fee policy is shared with the tested ledger. No live fee collection is implied.' },
    { id: 'runtime', label: 'Checkout and fulfillment runtime', status: 'blocked', detail: NOT_READY },
    { id: 'ai-mcp', label: 'AI & MCP', status: 'blocked', detail: 'Unverified feature scope; no AI or MCP service is activated.' },
    ...sandboxProofChecks(store, sales),
  ];
}

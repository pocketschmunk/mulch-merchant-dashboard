import { nativeProductionApproved, controlledVerificationApproved } from '@mulch/merchant-fees/src/payment-transport.js';

/** Construction is inert and never approves a store or a charge. Scoped verification
 * requires the SAME installed durable policy used by the shared fee repository;
 * no alternate engine, reservation or native-attestation override is introduced.
 * A one-day review remains one day: immutable grant/review bindings are never
 * renewed here to accommodate a multi-week verification schedule. */
export function createCustomerPaymentReadiness({ env = {}, models } = {}) {
  const native = nativeProductionApproved(env);
  const scoped = !native && env.MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED === 'yes';
  const policy = models?.fees?.paymentAuthorization;
  const installed = !!policy && models?.fees?.repository?.paymentAuthorization === policy
    && ['schemaReady', 'assertAllowed', 'withPayment', 'assertReserved'].every(name => typeof policy[name] === 'function');
  const configured = native || (scoped && controlledVerificationApproved(env) && installed);
  async function ready() {
    if (!configured) return false;
    if (!scoped) return true;
    try { return await policy.schemaReady() === true; } catch { return false; }
  }
  async function assertReserved(row, attempt, snapshot, operation) {
    if (!scoped) return;
    // Historical capture proof never calls assertAllowed/withPayment, consumes
    // another cap slot, refreshes a review or depends on current grant expiry.
    await policy.assertReserved({ storeId: row.store_id, attemptId: attempt.id, grossMinor: String(attempt.gross_minor),
      ownerId: row.owner_id, shopId: row.shop_id, shopDomain: snapshot.binding.shopDomain,
      parentAccountId: row.parent_account_id, accountId: row.account_id, productId: row.product_id,
      reviewId: row.review_id, shippingResourceId: snapshot.review.shipping_resource_id ?? null,
      shippingVersion: snapshot.review.shipping_version ?? null, mode: 'verification', ...(operation ? { operation } : {}) });
  }
  return Object.freeze({ configured, scoped, ready, assertReserved });
}

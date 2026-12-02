import { SANDBOX_ORIGIN } from './sandbox-whop.js';

const STORE = '4d34a430-95c6-4ca2-9612-bbc841597cb4';
const SHOP = 'mulch-integration-test.myshopify.com';
const OWNER = 'main@mulchcheckout.com';
const FLAGS = ['LIVE_PAYMENT_ACTIVATION_APPROVED', 'TAX_INCLUSIVE_SANDBOX_VERIFIED',
  'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE', 'BUYER_FEES_DISABLED_VERIFIED'];

/** Finite internal owner-authorized sandbox setup; no public route or payment operation.
 * A durable merchant intent is created by onboarding BEFORE its account POST. Any
 * existing intent, including an uncertain one, prevents automatic startup replay.
 * An explicit paid owner's Connect action can resume that SAME immutable intent.
 */
export async function provisionApprovedSandboxMerchant({ pool, env, onboarding, entitlements } = {}) {
  if (env?.MULCH_SANDBOX_MERCHANT_PROVISION_ONCE !== 'yes') return { skipped: true, reason: 'not_requested' };
  if (env.MULCH_SANDBOX !== 'yes' || env.APP_ORIGIN !== SANDBOX_ORIGIN || env.WHOP_ENVIRONMENT !== 'disabled'
    || FLAGS.some(flag => env[flag] !== 'false') || onboarding?.configured !== true) {
    return { skipped: true, reason: 'sandbox_guard' };
  }
  const client = await pool.connect(); let acquired = false, discard = false;
  try {
    acquired = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired',
      [`mulch-sandbox-merchant-startup:${STORE}`])).rows[0]?.acquired === true;
    if (!acquired) return { skipped: true, reason: 'already_running' };
    const existing = (await client.query('SELECT 1 FROM mulch_sandbox_merchant_accounts WHERE store_id=$1', [STORE])).rows.length;
    if (existing) return { skipped: true, reason: 'durable_intent_exists' };
    const saved = (await client.query(`SELECT s.id,s.owner_id,s.shop_domain,u.email,u.name,u.email_verified_at
      FROM mulch_app_stores s JOIN mulch_users u ON u.id=s.owner_id
      WHERE s.id=$1 AND s.shop_domain=$2 AND u.email=$3 AND u.email_verified_at IS NOT NULL`, [STORE, SHOP, OWNER])).rows[0];
    if (!saved) return { skipped: true, reason: 'exact_verified_owner_required' };
    // Native billing refresh is not a session impersonation or entitlement override.
    const access = await entitlements.refresh({ id: saved.owner_id, email: saved.email, name: saved.name });
    if (access?.hasAccess !== true) return { skipped: true, reason: 'current_paid_membership_required' };
    // The service repeats paid-store lease and native Shopify identity before
    // persisting its immutable child-create intent. It never submits KYC/bank data.
    const result = await onboarding.provisionOnce({ id: saved.id, owner_id: saved.owner_id, shop_domain: saved.shop_domain });
    if (result.skipped === true) return { skipped: true, reason: 'durable_intent_exists' };
    // Discard the transient provider URL: neither URLs, nonce tokens nor PII are logged.
    return { skipped: false, accountCreated: result.accountCreated === true, state: result.state,
      cardPaymentsStatus: result.cardPaymentsStatus, verificationApproved: result.verificationApproved === true,
      payoutStatus: 'unavailable_in_sandbox', readyForPayments: false, realChargePerformed: false };
  } finally {
    if (acquired) { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',
      [`mulch-sandbox-merchant-startup:${STORE}`]); } catch { discard = true; } }
    client.release(discard);
  }
}

import { object, uuid, integer, text, fail } from './security.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from './owner-admin.js';
import { nativeProductionApproved } from '@mulch/merchant-fees/src/payment-transport.js';

export function createMerchantPaymentActivation({ pool, models, authority, review, env = {}, checkout }) {
  const settings = Object.freeze({ ...env });
  const policy = models.fees.paymentAuthorization;
  async function administrator(user) {
    if (!OWNER_ADMIN_USER_ID || user?.id !== OWNER_ADMIN_USER_ID || user?.email !== OWNER_ADMIN_EMAIL) {
      fail('owner_admin_required','Only the verified Mulch owner administrator can authorize customer payments.',403);
    }
    const result = await pool.query("SELECT id FROM mulch_users WHERE id=$1 AND email=$2 AND auth_provider='email' AND email_verified_at IS NOT NULL",[user.id,user.email]);
    if (result.rows.length !== 1) fail('owner_admin_required','A current durable verified owner administrator is required.',403);
  }
  async function status(row) {
    const value = await policy.status(row.id);
    let enabled = false;
    if (checkout.configured === true && value.current && value.scopes.includes('one_time')) {
      try { await policy.assertAllowed({storeId:row.id,operation:'one_time'}); enabled = true; } catch { /* No implicit activation. */ }
    }
    return { ...value,enabled,
      reason:enabled ? null : !checkout.configured ? 'payment_transport_disabled' : value.reason,
      nativeFinancialVerificationComplete:nativeProductionApproved(settings),
      message:'One-time checkout is verified first. Subscriptions, saved-card upsells and retention require their own approved scopes and financial acceptance.' };
  }
  async function approve(user, input) {
    await administrator(user);
    object(input,['storeId','reviewId','mode','operations','maxGrossMinor','maxPayments','expiresAt','approvalReference','confirmed'],
      ['storeId','reviewId','mode','operations','maxGrossMinor','maxPayments','expiresAt','approvalReference','confirmed']);
    uuid(input.storeId); uuid(input.reviewId); integer(input.maxPayments,'Maximum payment submissions',1,100000);
    text(input.approvalReference,'Explicit payment approval reference',200);
    if (input.confirmed !== true || !['verification','live'].includes(input.mode)
      || !Array.isArray(input.operations) || !input.operations.length || new Set(input.operations).size !== input.operations.length
      || input.operations.some(value => !['one_time','subscription','upsell','retention'].includes(value))
      || typeof input.maxGrossMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(input.maxGrossMinor)) {
      fail('payment_authorization_invalid','Explicit bounded USD payment scopes and submission limits are required.');
    }
    const expiry = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : NaN;
    if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now()+30*86400000) {
      fail('payment_authorization_invalid','Payment authorization must expire within thirty days.');
    }
    if (input.operations.includes('retention') && !input.operations.includes('subscription')) {
      fail('payment_authorization_invalid','Retention also requires an approved subscription scope.');
    }
    if (input.mode === 'live') {
      if (!nativeProductionApproved(settings)) fail('native_financial_proof_required','Verified native tax, fees and routing are required before live activation.',409);
      const evidence = await pool.query(`SELECT a.id FROM mulch_fee_attempts a JOIN mulch_shopper_orders o
        ON o.attempt_id=a.id AND o.store_id=a.store_id::uuid AND o.payment_id=a.payment_id
        WHERE a.store_id=$1 AND a.status='succeeded' AND a.counted_at IS NOT NULL
        AND a.actual_fee_minor=a.fee_minor AND o.state='recorded' LIMIT 1`,[input.storeId]);
      if (!evidence.rows.length) fail('native_financial_proof_required','A verified captured payment, collected fee and recorded Shopify order are required before live activation.',409);
    }
    return authority.withStore(input.storeId, async context => {
      const approved = await review.current(context.row);
      if (!approved || approved.id !== input.reviewId || approved.account_id !== context.binding.accountId
        || Date.parse(approved.expires_at) < expiry) {
        fail('payment_review_required','The exact current catalog review must cover the full authorization period.',409);
      }
      await context.assertCurrent();
      const value = await policy.approve({storeId:context.row.id,ownerId:context.row.owner_id,
        shopId:context.binding.shopId,shopDomain:context.binding.shopDomain,parentAccountId:context.binding.parentAccountId,
        accountId:context.binding.accountId,productId:approved.product_id,reviewId:approved.id,
        shippingResourceId:approved.shipping_resource_id ?? null,shippingVersion:approved.shipping_version ?? null,
        mode:input.mode,operations:input.operations,maxGrossMinor:input.maxGrossMinor,maxPayments:input.maxPayments,
        expiresAt:input.expiresAt,approvalReference:input.approvalReference,approvedBy:user.id});
      return {activation:value,financialOperationPerformed:false,transportActivated:false};
    });
  }
  async function revoke(user, input) {
    await administrator(user);
    object(input,['storeId','grantId'],['storeId','grantId']); uuid(input.storeId); uuid(input.grantId);
    const value = await policy.revoke({...input,approvedBy:user.id});
    return {activation:value,financialOperationPerformed:false};
  }
  async function releaseUnknownAttempt(user, input) {
    await administrator(user);
    object(input,['storeId','attemptId','reason','confirmed'],['storeId','attemptId','reason','confirmed']);
    uuid(input.storeId); uuid(input.attemptId); text(input.reason,'Owner verification reason',300);
    if (input.confirmed !== true) fail('invalid_input','Explicit owner confirmation is required.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const store = (await client.query('SELECT id,pending_attempt_id FROM mulch_fee_stores WHERE id=$1 FOR UPDATE',[input.storeId])).rows[0];
      if (!store || store.pending_attempt_id !== input.attemptId) {
        fail('attempt_not_pending','That attempt does not hold the store serialization slot.',409);
      }
      const attempt = (await client.query('SELECT id,store_id,status,payment_id,counted_at,first_submit_at,created_at FROM mulch_fee_attempts WHERE id=$1 FOR UPDATE',[input.attemptId])).rows[0];
      if (!attempt || attempt.store_id !== input.storeId || attempt.status !== 'unknown' || attempt.payment_id || attempt.counted_at) {
        fail('unsafe_release','Only an unknown attempt with no provider payment ID and no counted capture can be released.',409);
      }
      const anchor = Date.parse(attempt.first_submit_at || attempt.created_at);
      if (!Number.isFinite(anchor) || Date.now() - anchor <= 5 * 60_000) {
        fail('unsafe_release','Wait until the replay window expires and verify no provider charge exists before releasing.',409);
      }
      await client.query("UPDATE mulch_fee_attempts SET status='failed',issue='owner_verified_no_provider_charge',payload_ciphertext=NULL,updated_at=now() WHERE id=$1",[input.attemptId]);
      await client.query('UPDATE mulch_fee_stores SET pending_attempt_id=NULL,updated_at=now() WHERE id=$1 AND pending_attempt_id=$2',[input.storeId,input.attemptId]);
      await client.query('COMMIT');
      return { released: true, storeId: input.storeId, attemptId: input.attemptId, financialOperationPerformed: false };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  return Object.freeze({status,approve,revoke,releaseUnknownAttempt});
}

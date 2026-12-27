import { FeeError } from './policy.js';
import { createPaymentAuthorization } from './payment-authorization.js';

export const NATIVE_PAYMENT_GATES = Object.freeze(['LIVE_PAYMENT_ACTIVATION_APPROVED','TAX_INCLUSIVE_SANDBOX_VERIFIED','ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE','BUYER_FEES_DISABLED_VERIFIED']);
export const nativeProductionApproved = env => NATIVE_PAYMENT_GATES.every(key => env[key] === 'true');
// This is a separate, explicit authorization for bounded native verification,
// never evidence that tax, fee collection or live readiness have been proved.
// Every deployed charge entrypoint also installs the durable per-store policy.
export const controlledVerificationApproved = env => env.LIVE_PAYMENT_ACTIVATION_APPROVED === 'true'
  && env.MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED === 'yes';
export const productionPaymentApproved = env => nativeProductionApproved(env) || controlledVerificationApproved(env);

export function createScopedPaymentAuthorization({ pool, env = {} }) {
  const settings = Object.freeze({ ...env });
  const policy = createPaymentAuthorization({ pool });
  async function authorized(input) {
    if (settings.WHOP_ENVIRONMENT !== 'production' || !productionPaymentApproved(settings)) {
      throw new FeeError('merchant_payments_disabled','Customer payments remain disabled until explicit scoped verification or verified live activation.',503);
    }
    return policy.assertAllowed(nativeProductionApproved(settings) ? input : {...input,mode:'verification'});
  }
  return Object.freeze({
    schemaReady: () => policy.schemaReady(),
    status: storeId => policy.status(storeId),
    approve: input => policy.approve(input),
    revoke: input => policy.revoke(input),
    assertAllowed: authorized,
    assertReserved: (input, client) => policy.assertReserved(input, client),
    async withPayment(input, work) {
      await authorized(input);
      return policy.withPayment(nativeProductionApproved(settings) ? input : {...input,mode:'verification'}, work);
    }
  });
}

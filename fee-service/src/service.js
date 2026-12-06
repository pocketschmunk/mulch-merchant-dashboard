import { FeeError, POLICY_VERSION } from './policy.js';
import { FeeEngine } from './engine.js';
import { WhopPaymentAdapter } from './whop-payment-adapter.js';
import { expectedCheckout, requestHash } from './payment-contract.js';

const checkoutIntent = input => ({
  credential:input.confirmation_token,orderReference:input.order_reference,priceMinor:input.subtotal_minor,
  ...(input.billing_address ? {billingAddress:input.billing_address} : {}),
  ...(input.shipping_address ? {shippingAddress:input.shipping_address} : {}),
  ...(Object.prototype.hasOwnProperty.call(input,'expected_gross_minor') ? {expectedGrossMinor:input.expected_gross_minor} : {}),
  ...(Object.prototype.hasOwnProperty.call(input,'expected_tax_minor') ? {expectedTaxMinor:input.expected_tax_minor} : {}),
  ...(Object.prototype.hasOwnProperty.call(input,'override_tax_type') ? {taxTreatment:input.override_tax_type} : {})
});

/** Legacy merchant bridge facade. Every runtime instance is explicitly Whop-only.
 * This extraction adds no public shopper route, persisted per-attempt provider
 * identity, route selector, registry, fallback or safe runtime provider switching.
 * Inheritance preserves legacy submit/reconcile override seams and public keys.
 */
export class FeeService extends FeeEngine {
  constructor({repository,provider,vault,env = process.env}) {
    super({repository,adapter:new WhopPaymentAdapter({provider,env}),vault});
    this.provider = provider; this.env = env;
  }
  async connect(storeId, useCase = 'account_onboarding') {
    let store = await this.repository.getStore(storeId);
    if (!store.shopify_verified) throw new FeeError('connect_shopify_first', 'Verify Shopify ownership before connecting payments.', 409);
    if (!store.account_id) {
      const account = await this.provider.createAccount(store);
      store = await this.repository.bindAccount(storeId, account.id);
    }
    const link = await this.provider.link(store.account_id,this.env.PUBLIC_APP_ORIGIN,useCase);
    return { storeId, state:'verification_not_finished', ...link };
  }
  async refresh(storeId) {
    const store = await this.repository.getStore(storeId);
    if (!store.account_id) throw new FeeError('account_not_connected', 'Connect payments first.', 409);
    const account = await this.provider.account(store.account_id);
    const verified = this.provider.verified(account,store.account_id);
    await this.repository.setProviderVerified(storeId,verified);
    return {storeId,state:verified ? 'payments_connected' : 'verification_not_finished',
      readyForPayments:verified && !store.fee_review_required && store.access_verified && store.shopify_verified && store.store_review_approved && store.consent_policy_version === POLICY_VERSION && Boolean(store.consent_reference && store.product_id)};
  }
  async charge(storeId, key, input) {
    return super.charge(storeId,key,checkoutIntent(input),{requestHash:requestHash(input)});
  }
  validateExpectedCheckout(input) {
    if (!input) return null;
    const expected = expectedCheckout(checkoutIntent(input));
    return expected ? {grossMinor:expected.grossMinor,taxMinor:expected.taxMinor,overrideTaxType:expected.taxTreatment} : null;
  }
  verifyQuote(quote, accountId) {
    // Existing direct callers still supply a native Whop quote.
    this.validateQuote(this.adapter.normalizeQuote(quote),accountId);
  }
  async webhook(event) { return super.webhook(this.adapter.normalizeEvent(event)); }
}

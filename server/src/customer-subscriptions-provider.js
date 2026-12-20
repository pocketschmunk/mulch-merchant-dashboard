import { FeeError } from '@mulch/merchant-fees/src/policy.js';
import { WhopPaymentAdapter } from '@mulch/merchant-fees/src/whop-payment-adapter.js';
import { WhopProvider, API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';

/** Contracts researched 2026-12-10, installed @whop/sdk 2.8.1:
 * https://docs.whop.com/developer/guides/save-payment-methods
 * https://docs.whop.com/api-reference/payments/create-payment
 * https://docs.whop.com/api-reference/setup-intents/retrieve-setup-intent
 * https://docs.whop.com/api-reference/permissions/check-permissions
 * Native automatic renewal variants have static application fees, not a
 * per-payment lifetime-gross tier hook. Do NOT create such a variant here.
 * Controlled scheduled one-time charges are the documented supported alternative.
 */
export const CUSTOMER_SUBSCRIPTION_SCOPES = Object.freeze(['payment:charge', 'payment:basic:read',
  'payment:setup_intent:read', 'member:basic:read']);
const bad = () => { throw new FeeError('customer_subscriptions_provider_unavailable', 'Subscription provider access is unavailable.', 503); };
const id = (value, prefix) => typeof value === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9]{1,100}$`).test(value);

/** No constructor network activity. Charging stays on the original provider.
 * Setup/member GETs require an independently supplied read-only credential;
 * never broaden, reuse or silently fall back to the shopper/onboarding/billing key.
 * Parent identity is verified before any child-account reads. No setup POSTs. */
export function createCustomerSubscriptionProvider({ paymentProvider, env = {}, fetcher = fetch } = {}) {
  const settings = Object.freeze({ ...env }), reader = settings.MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY;
  const configured = paymentProvider instanceof WhopProvider && typeof fetcher === 'function'
    && typeof reader === 'string' && !!reader && !['WHOP_API_KEY','MULCH_MERCHANT_WHOP_API_KEY','MULCH_BILLING_API_KEY'].some(k => reader === settings[k]);
  function guard() {
    if (!configured || paymentProvider.mode !== 'production' || settings.WHOP_ENVIRONMENT !== 'production'
      || settings.WHOP_PLATFORM_ACCOUNT_ID !== MERCHANT_WHOP_PARENT || !settings.WHOP_API_KEY
      || paymentProvider.env.WHOP_API_KEY !== settings.WHOP_API_KEY
      || paymentProvider.env.WHOP_PLATFORM_ACCOUNT_ID !== MERCHANT_WHOP_PARENT
      || settings.WHOP_API_KEY === settings.MULCH_MERCHANT_WHOP_API_KEY || settings.WHOP_API_KEY === settings.MULCH_BILLING_API_KEY) bad();
    paymentProvider.guard();
  }
  async function read(path, deadline = Date.now() + 15000, credential = reader, version = API_VERSION_DATE) {
    guard(); if (!Number.isFinite(deadline) || deadline <= Date.now()) bad();
    let response;
    try { response = await fetcher(`https://api.whop.com/api/v1${path}`, {
      method:'GET', redirect:'error', signal:AbortSignal.timeout(Math.max(1,Math.min(15000,deadline-Date.now()))),
      headers:{Authorization:`Bearer ${credential}`,'Api-Version-Date':version,Accept:'application/json'}
    }); } catch { bad(); }
    if (!response.ok) bad();
    try { return await response.json(); } catch { bad(); }
  }
  let parentValidUntil = 0, parentPending = null;
  async function parent(deadline) {
    if (parentValidUntil > Date.now()) return;
    if (!parentPending) parentPending = read('/accounts/me',deadline,reader,'2026-12-01').then(value => {
      if (value?.id !== MERCHANT_WHOP_PARENT) bad(); parentValidUntil = Date.now()+60000;
    }).finally(() => { parentPending = null; });
    await parentPending;
  }
  async function ownedRead(path,deadline) { await parent(deadline); return read(path,deadline); }
  return Object.freeze({ configured,paymentProvider,guard,
    async setupIntent(value,deadline) { if (!id(value,'sint')) bad(); return ownedRead(`/setup_intents/${value}`,deadline); },
    async member(value,deadline) { if (!id(value,'mber')) bad(); return ownedRead(`/members/${value}`,deadline); },
    async permissions(accountId,actions,deadline) {
      if (!id(accountId,'biz') || accountId === MERCHANT_WHOP_PARENT || !Array.isArray(actions)
        || actions.some(action => !CUSTOMER_SUBSCRIPTION_SCOPES.includes(action))) bad();
      await parent(deadline);
      const groups = [actions.filter(a => ['payment:charge','payment:basic:read'].includes(a)),actions.filter(a => ['payment:setup_intent:read','member:basic:read'].includes(a))];
      const results = await Promise.all(groups.map((subset,i) => subset.length ? read(`/permissions?${new URLSearchParams({resource_id:accountId,actions:subset.join(',')})}`,deadline,i === 0 ? settings.WHOP_API_KEY : reader) : {data:[]}));
      if (results.some(r => !Array.isArray(r?.data))) bad();
      return {data:results.flatMap(r => r.data)};
    }
  });
}

/** Only the private controller constructs this adapter. There is no public
 * saved-method payment endpoint. Engine calculation, rounding, store serialization,
 * exact tax quotes, vault and native fee reconciliation remain unchanged.
 * Every submit, including replay, is guarded. The controller additionally refuses
 * ALL second submissions once its durable cycle marker exists.
 */
export class CustomerSubscriptionPaymentAdapter extends WhopPaymentAdapter {
  validateIntent(intent) {
    const credential = intent?.credential;
    // Trials are schedule receipts, not payments. Even a trusted internal caller
    // cannot convert the free interval into a zero-money saved-card submission.
    if (typeof intent?.priceMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(intent.priceMinor)) {
      throw new FeeError('customer_subscription_zero_charge_forbidden', 'Only a real positive-price cycle may submit a saved-card payment.', 409);
    }
    if (!credential || typeof credential !== 'object' || Object.keys(credential).sort().join(',') !== 'memberId,offSession,paymentMethodId'
      || !id(credential.memberId, 'mber') || !id(credential.paymentMethodId, 'payt')
      || typeof credential.offSession !== 'boolean') {
      throw new FeeError('customer_subscription_method_invalid', 'A verified immutable saved-method identity is required.', 409);
    }
  }
  paymentPayload(preparation, quote, calculation) {
    const { confirmation_token: _unused, ...body } = super.paymentPayload(preparation, quote, calculation);
    const credential = preparation.intent.credential;
    return { ...body, member_id: credential.memberId, payment_method_id: credential.paymentMethodId, off_session: credential.offSession };
  }
}

import { FeeError, major, moneyMinor, POLICY_VERSION } from './policy.js';

const ACCOUNT = /^biz_[A-Za-z0-9]+$/;
const QUOTE = /^pq_[A-Za-z0-9]+$/;
const PAYMENT = /^pay_[A-Za-z0-9]+$/;
const STATES = new Set(['draft','open','authorized','paid','pending','uncollectible','unresolved','void']);
const TERMINAL_FAILED_SUBSTATUSES = new Set(['failed','blocked','canceled','price_too_low','uncollectible']);

/** Whop-only adapter over the existing native transport (including bridge guards).
 * No SDK calls, provider registry, alternative route or fallback live here.
 */
export class WhopPaymentAdapter {
  constructor({provider,env = process.env}) { this.provider = provider; this.env = env; }

  validateIntent(intent) {
    if (!intent.credential) throw new FeeError('unsupported_saved_method','This release issues one-time confirmation-token purchases only. Controlled saved-method renewals need a separately verified integration.',409);
    if (typeof intent.credential !== 'string' || !/^ctok_[A-Za-z0-9]+$/.test(intent.credential)) {
      throw new FeeError('invalid_input', 'Confirmation token is invalid.');
    }
  }

  prepare({store,intent,attempt}) {
    const origin = new URL(this.env.PUBLIC_APP_ORIGIN);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new FeeError('invalid_return_origin','PUBLIC_APP_ORIGIN must be a plain HTTPS origin.',503);
    const base = {
      account_id:store.account_id,
      variant:{product_id:store.product_id,currency:'usd',billing_type:'one_time',
        initial_price:major(intent.priceMinor),title:`Mulch order ${intent.orderReference}`.slice(0,30),
        ...(intent.taxTreatment !== undefined ? {override_tax_type:intent.taxTreatment} : {})},
      ...(intent.billingAddress ? {address:intent.billingAddress} : {}),
      ...(intent.shippingAddress ? {shipping_address:intent.shippingAddress} : {}),
      presentment_currency:'usd'
    };
    return {store,intent,attempt,base,origin:origin.origin};
  }

  async baseQuote(preparation, key) {
    return this.normalizeQuote(await this.provider.quote(preparation.base,key));
  }

  async feeQuote(preparation, calculation, key) {
    // Whop's variant initial-price restriction is not a shared fee policy.
    if (BigInt(calculation.feeMinor) >= BigInt(preparation.intent.priceMinor)) throw new FeeError('fee_exceeds_variant_price', 'Fee must be less than the variant initial price.');
    const base = preparation.base;
    return this.normalizeQuote(await this.provider.quote({ ...base,
      variant:{...base.variant,application_fee_amount:major(calculation.feeMinor)}
    },key));
  }

  normalizeQuote(quote) {
    if (!quote || typeof quote.id !== 'string' || !QUOTE.test(quote.id)
      || typeof quote.account_id !== 'string' || !ACCOUNT.test(quote.account_id) || quote.currency !== 'usd') {
      throw new FeeError('invalid_quote', 'Quote must belong to the bound connected account in USD.', 502);
    }
    return {id:quote.id,accountId:quote.account_id,currency:quote.currency,
      expiresAt:quote.expires_at,
      payable:['calculated','not_applicable'].includes(quote.tax_status) && !['ip_address','presentment_country'].includes(quote.located_by),
      grossMinor:moneyMinor(quote.total).toString(),taxMinor:moneyMinor(quote.tax_amount).toString()};
  }

  paymentPayload(preparation, quote, calculation) {
    const {store,intent,attempt,origin} = preparation;
    // Keep native property order and contents: existing ciphertext/replay commands
    // contain this raw object, NOT a normalized/provider-tagged wrapper.
    return {
      account_id:store.account_id,quote_id:quote.id,capture:true,confirmation_token:intent.credential,
      ...(intent.shippingAddress ? {shipping_address:intent.shippingAddress} : {}),
      return_url:`${origin}/checkout/return`,
      metadata:{mulch_attempt_id:attempt.id,mulch_store_id:attempt.store_id,mulch_order_reference:intent.orderReference,
        mulch_fee_policy:POLICY_VERSION,mulch_fee_basis_points:String(calculation.basisPoints),
        mulch_expected_gross_minor:calculation.grossMinor,mulch_expected_fee_minor:calculation.feeMinor}
    };
  }

  async submit(payload, key) {
    const payment = await this.provider.createPayment(payload,key);
    if (!payment || typeof payment.id !== 'string' || !PAYMENT.test(payment.id)) throw new FeeError('invalid_payment_response', 'Provider did not return a payment ID.', 502);
    return {id:payment.id};
  }

  async payment(id) { return this.normalizePayment(await this.provider.payment(id)); }

  normalizePayment(payment) {
    if (!payment || typeof payment.id !== 'string' || !PAYMENT.test(payment.id)
      || typeof payment.account_id !== 'string' || !ACCOUNT.test(payment.account_id)
      || typeof payment.quote_id !== 'string' || !QUOTE.test(payment.quote_id) || !STATES.has(payment.status)) {
      throw new FeeError('invalid_payment_response', 'Provider payment identity or status is invalid.', 502);
    }
    const paid = payment.paid_at !== null && payment.paid_at !== undefined;
    if (paid && (typeof payment.paid_at !== 'string' || !Number.isFinite(new Date(payment.paid_at).getTime()))) {
      throw new FeeError('invalid_payment_response', 'Provider payment collection timestamp is invalid.', 502);
    }
    // Native paid + paid_at proves collection, not an authorization hold.
    const captured = payment.status === 'paid' && paid;
    const terminalSubstatus = !paid && typeof payment.substatus === 'string' && TERMINAL_FAILED_SUBSTATUSES.has(payment.substatus)
      ? payment.substatus : null;
    const state = ['paid','void','uncollectible'].includes(payment.status)
      ? payment.status
      : terminalSubstatus ? 'failed' : 'pending';
    return {id:payment.id,accountId:payment.account_id,quoteId:payment.quote_id,
      attemptId:payment.metadata?.mulch_attempt_id,storeId:payment.metadata?.mulch_store_id,
      state,paid,captured,
      ...(terminalSubstatus ? {failureCode:`provider_${terminalSubstatus}`} : {}),
      grossMinor:captured ? moneyMinor(payment.amount_charged).toString() : null,
      taxMinor:captured ? (payment.tax_amount === null ? '0' : moneyMinor(payment.tax_amount).toString()) : null,
      refundedMinor:captured && payment.presentment_refunded_amount !== null && payment.presentment_refunded_amount !== undefined
        ? moneyMinor(payment.presentment_refunded_amount).toString() : '0'};
  }

  async collectedFee(payment) {
    // The unchanged transport proves collected native application_fee lines for
    // this matched payment. Never infer collection from quote/metadata amounts.
    const collectedFeeMinor = await this.provider.applicationFee(payment.id);
    return {paymentId:payment.id,accountId:payment.accountId,quoteId:payment.quoteId,
      attemptId:payment.attemptId,storeId:payment.storeId,collectedFeeMinor};
  }

  normalizeEvent(event) {
    if (!['payment.succeeded','payment.failed'].includes(event?.type)) return null;
    if (typeof event.id !== 'string' || !event.id || typeof event.account_id !== 'string' || !ACCOUNT.test(event.account_id)
      || typeof event.data?.id !== 'string' || !PAYMENT.test(event.data.id)) {
      throw new FeeError('invalid_event', 'A pinned payment event requires account and payment IDs.');
    }
    return {id:event.id,type:event.type,kind:event.type === 'payment.succeeded' ? 'succeeded' : 'failed',
      accountId:event.account_id,paymentId:event.data.id,
      // Preserve the legacy native UUID recovery rule; the engine has no UUID rule.
      attemptId:typeof event.data.metadata?.mulch_attempt_id === 'string' && /^[a-f0-9-]{36}$/.test(event.data.metadata.mulch_attempt_id)
        ? event.data.metadata.mulch_attempt_id : undefined,
      storeId:event.data.metadata?.mulch_store_id};
  }
}

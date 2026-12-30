import { feeFor, FeeError, minor } from './policy.js';
import { publicAttempt } from './repository.js';
import { expectedCheckout, reference, requestHash } from './payment-contract.js';

/** Shared normalized orchestration, not a public shopper checkout integration.
 * The current durable repository/schema remains Whop-only: attempts do NOT
 * persist provider/route identity, and ID uniqueness is NOT route-scoped. A
 * future production adapter requires an explicit durable route snapshot and
 * uniqueness migration before onboarding. Never switch adapters on an existing
 * attempt. FeeService explicitly selects Whop; no runtime registry/fallback exists.
 */
export class FeeEngine {
  constructor({repository,adapter,vault,paymentOperation = 'one_time',paymentBinding = {}}) {
    this.repository = repository; this.adapter = adapter; this.vault = vault;
    this.paymentOperation = paymentOperation; this.paymentBinding = paymentBinding;
  }

  authorizationInput(storeId, extra = {}) {
    return { ...this.paymentBinding, storeId, operation:this.paymentOperation, ...extra };
  }

  async charge(storeId, key, intent, {requestHash: originalHash} = {}) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) throw new FeeError('invalid_input', 'A normalized payment intent is required.');
    const expected = expectedCheckout(intent);
    this.adapter.validateIntent(intent);
    minor(intent.priceMinor,'price');
    reference(intent.orderReference,'invalid_input');
    const start = await this.repository.start(storeId,key,originalHash ?? requestHash(intent),intent.orderReference);
    let attempt = start.attempt;
    if (!start.created) {
      if (attempt.payment_id) return this.reconcile(attempt.id);
      if (['prepared','unknown','submitting'].includes(attempt.status)) return this.submit(attempt.id);
      if (attempt.status !== 'quoting') return publicAttempt(attempt);
    }
    const store = start.store;
    try {
      // Production entrypoints install this policy. Unit adapters may supply
      // their own repository; the native payment and reconciliation contract is unchanged.
      if (this.repository.paymentAuthorization) await this.repository.paymentAuthorization.assertAllowed(this.authorizationInput(storeId,{attemptId:attempt.id}));
      const preparation = this.adapter.prepare({store,intent,attempt});
      const first = await this.adapter.baseQuote(preparation,`${attempt.id}-quote-base`);
      this.validateQuote(first,store.account_id);
      const grossMinor = first.grossMinor;
      if (expected && (grossMinor !== expected.grossMinor || first.taxMinor !== expected.taxMinor)) {
        throw new FeeError('quote_unexpected_total', 'Provider quote does not match the expected checkout total or tax.', 409);
      }
      const calculation = feeFor({lifetimeMinor:store.lifetime_minor,grossMinor,earnedBasisPoints:store.earned_basis_points});
      const final = await this.adapter.feeQuote(preparation,calculation,`${attempt.id}-quote-fee`);
      this.validateQuote(final,store.account_id);
      if (final.grossMinor !== grossMinor || final.taxMinor !== first.taxMinor
        || (expected && (final.grossMinor !== expected.grossMinor || final.taxMinor !== expected.taxMinor))) {
        throw new FeeError('quote_changed', 'Tax or customer total changed after adding the software fee. No charge was submitted.', 409);
      }
      const payment = this.adapter.paymentPayload(preparation,final,calculation);
      // Raw native payload and existing encryption AAD/key remain unchanged.
      await this.repository.prepare(attempt.id,final.id,final.taxMinor,calculation,this.vault.seal(payment,attempt.id),final.expiresAt);
    } catch (error) {
      await this.repository.fail(attempt.id,error.code || 'quote_preparation_failed');
      throw error;
    }
    return this.submit(attempt.id);
  }

  validateQuote(quote, accountId) {
    if (!quote) throw new FeeError('invalid_quote', 'Quote must belong to the bound connected account in USD.', 502);
    reference(quote.id,'invalid_quote'); reference(quote.accountId,'invalid_quote');
    if (quote.accountId !== accountId || quote.currency !== 'usd') throw new FeeError('invalid_quote', 'Quote must belong to the bound connected account in USD.', 502);
    const expires = typeof quote.expiresAt === 'string' ? new Date(quote.expiresAt).getTime() : NaN;
    if (!quote.expiresAt || !Number.isFinite(expires) || expires <= Date.now()) throw new FeeError('quote_expired', 'Provider quote has expired or has an invalid expiry.', 409);
    if (quote.payable !== true) throw new FeeError('quote_not_payable','Tax must be authoritative and the quote must not be preview-only.',409);
    const gross = minor(quote.grossMinor,'quoted gross');
    const tax = minor(quote.taxMinor,'quoted tax');
    if (tax > gross) throw new FeeError('invalid_quote','Quoted tax cannot exceed customer gross.',502);
  }

  async submit(attemptId) {
    const claimed = await this.repository.claim(attemptId);
    if (!claimed) return publicAttempt(await this.repository.getAttempt(attemptId));
    try {
      const submit = () => this.adapter.submit(this.vault.open(claimed.payload_ciphertext,attemptId),`mulch-payment-${attemptId}`);
      // A permanent reservation precedes native POST. Unknown outcomes retain
      // their budget and original command; revocation never authorizes a replay.
      const payment = this.repository.paymentAuthorization
        ? await this.repository.paymentAuthorization.withPayment(this.authorizationInput(claimed.store_id,
          {attemptId,grossMinor:claimed.gross_minor}),submit)
        : await submit();
      reference(payment?.id);
      await this.repository.submitted(attemptId,payment.id);
    } catch (error) {
      if (error.code === 'provider_precharge_refused' && !claimed.replayed) await this.repository.fail(attemptId,error.providerCode,true);
      else await this.repository.unknown(attemptId);
      throw error;
    }
    return this.reconcile(attemptId);
  }

  matchesPayment(payment, attempt, store) {
    reference(payment?.id); reference(payment?.accountId); reference(payment?.quoteId);
    return payment.id === attempt.payment_id && payment.accountId === store.account_id
      && store.id === attempt.store_id && payment.quoteId === attempt.quote_id
      && payment.attemptId === attempt.id && payment.storeId === attempt.store_id;
  }

  validatePaymentState(payment) {
    if (!['pending','paid','void','uncollectible','failed'].includes(payment.state)
      || typeof payment.paid !== 'boolean' || typeof payment.captured !== 'boolean'
      || (payment.captured && (!payment.paid || payment.state !== 'paid'))) {
      throw new FeeError('invalid_payment_response', 'Provider payment collection state is invalid.', 502);
    }
    minor(payment.refundedMinor,'refunded amount');
  }

  validateFeeProof(proof, attempt, store) {
    for (const field of ['paymentId','accountId','quoteId','attemptId','storeId']) reference(proof?.[field],'invalid_fee_response');
    if (proof.collectedFeeMinor !== null) minor(proof.collectedFeeMinor,'collected application fee');
    return proof.paymentId === attempt.payment_id && proof.accountId === store.account_id
      && proof.quoteId === attempt.quote_id && proof.attemptId === attempt.id && proof.storeId === attempt.store_id;
  }

  async reconcile(attemptId) {
    const attempt = await this.repository.getAttempt(attemptId);
    if (!attempt.payment_id) return publicAttempt(await this.repository.expirePayload(attemptId));
    const store = await this.repository.getStore(attempt.store_id);
    const payment = await this.adapter.payment(attempt.payment_id);
    if (!this.matchesPayment(payment,attempt,store)) return this.incident(attempt,'provider_identity_mismatch');
    this.validatePaymentState(payment);
    if (['void','uncollectible','failed'].includes(payment.state) && !payment.paid && !payment.captured) {
      const issue = typeof payment.failureCode === 'string' && /^[a-z0-9_]{1,64}$/.test(payment.failureCode)
        ? payment.failureCode : `provider_${payment.state}`;
      return publicAttempt(await this.repository.fail(attemptId,issue,true));
    }
    if (payment.state !== 'paid' || !payment.paid || !payment.captured) return publicAttempt(attempt);
    minor(payment.grossMinor,'captured gross'); minor(payment.taxMinor,'captured tax');
    if (payment.grossMinor !== attempt.gross_minor || payment.taxMinor !== attempt.tax_minor) return this.incident(attempt,'captured_gross_or_tax_mismatch');
    const refunded = payment.refundedMinor;
    if (BigInt(refunded) > BigInt(payment.grossMinor)) throw new FeeError('refund_mismatch','Refund exceeds captured customer gross.',409);
    // Count verified customer capture independently, once, before fee evidence.
    await this.repository.capture(attemptId,refunded);
    const proof = await this.adapter.collectedFee(payment);
    if (!this.validateFeeProof(proof,attempt,store)) return this.incident(attempt,'provider_identity_mismatch');
    const actualFee = proof.collectedFeeMinor;
    if (actualFee === null) return publicAttempt(await this.repository.getAttempt(attemptId));
    await this.repository.recordActualFee(attemptId,actualFee);
    if (actualFee !== attempt.fee_minor) return this.incident(attempt,'application_fee_collection_mismatch');
    return publicAttempt(await this.repository.settle(attemptId,actualFee,refunded));
  }

  async incident(attempt, code) { return publicAttempt(await this.repository.review(attempt.id,code)); }

  async webhook(event) {
    if (event === null) return {ignored:true};
    try {
      for (const field of ['id','type','accountId','paymentId']) reference(event?.[field],'invalid_event');
      if (!['succeeded','failed'].includes(event.kind)) throw new Error('Invalid event kind');
      if (event.attemptId !== undefined) reference(event.attemptId,'invalid_event');
    } catch { throw new FeeError('invalid_event', 'A pinned payment event requires account and payment IDs.'); }
    // Existing repository projection only; these snake_case columns are not a
    // native provider event or a persisted provider-routing contract.
    const saved = await this.repository.eventBegin({id:event.id,type:event.type,account_id:event.accountId,data:{id:event.paymentId}});
    if (saved.processed_at) return {duplicate:true};
    let attempt = await this.repository.findPayment(event.accountId,event.paymentId);
    if (!attempt && event.attemptId !== undefined) {
      attempt = await this.repository.getAttempt(event.attemptId);
      const store = await this.repository.getStore(attempt.store_id);
      if (store.id !== attempt.store_id || store.account_id !== event.accountId || event.storeId !== store.id) throw new FeeError('event_account_mismatch', 'Event does not belong to the bound store.', 409);
      if (attempt.payment_id && attempt.payment_id !== event.paymentId) throw new FeeError('event_payment_mismatch', 'Event conflicts with a known payment.', 409);
      if (!attempt.payment_id) attempt = await this.repository.submitted(attempt.id,event.paymentId);
    }
    if (!attempt) { await this.repository.eventDone(event.id); return {ignored:true,reason:'not_a_mulch_command'}; }
    const result = await this.reconcile(attempt.id);
    // A signed success notification is not proof of capture + collected fee.
    if (['succeeded','failed','review'].includes(result.status)) await this.repository.eventDone(event.id);
    else throw new FeeError('reconciliation_pending', 'Provider fee/terminal state is not ready; retry reconciliation.', 503);
    return result;
  }
}

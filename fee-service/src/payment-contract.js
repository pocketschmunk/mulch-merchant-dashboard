import { createHash } from 'node:crypto';
import { FeeError, minor } from './policy.js';

const canonical = input => input && typeof input === 'object'
  ? (Array.isArray(input) ? input.map(canonical) : Object.fromEntries(Object.keys(input).sort().map(key => [key,canonical(input[key])]))) : input;
// Legacy callers MUST hash the exact original input, not the normalized intent.
export const requestHash = input => createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');

// References are opaque strings, never provider-prefixed IDs or coerced numbers.
export function reference(value, code = 'invalid_payment_response') {
  if (typeof value !== 'string' || !value.length || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) {
    throw new FeeError(code, 'Payment evidence requires nonempty opaque string references.', 502);
  }
  return value;
}

/**
 * Normalized intent: { credential: opaque, orderReference, priceMinor,
 * expectedGrossMinor?, expectedTaxMinor?, billingAddress?, shippingAddress?,
 * taxTreatment? }. Money is exact nonnegative integer-cent text; USD remains
 * the common policy/ledger currency. Only an adapter interprets credential.
 *
 * Quote: { id, accountId, currency, grossMinor, taxMinor, expiresAt, payable }.
 * Payment: { id, accountId, quoteId, attemptId, storeId, state, paid, captured,
 * grossMinor, taxMinor, refundedMinor }. state is pending/paid/void/uncollectible.
 * Collected fee proof: { paymentId, accountId, quoteId, attemptId, storeId,
 * collectedFeeMinor: string|null }; null means collection is not proven yet.
 * Event: { id, type, kind: succeeded|failed, accountId, paymentId,
 * attemptId?, storeId? }. type is an opaque ledger event label.
 * Adapter preparation and payment payloads are private native values. The
 * engine stores the payload directly in the existing vault, without an envelope.
 */
export function expectedCheckout(intent) {
  const hasGross = Object.prototype.hasOwnProperty.call(intent,'expectedGrossMinor');
  const hasTax = Object.prototype.hasOwnProperty.call(intent,'expectedTaxMinor');
  const hasType = Object.prototype.hasOwnProperty.call(intent,'taxTreatment');
  if (!hasGross && !hasTax && !hasType) return null;
  if (hasGross !== hasTax) throw new FeeError('invalid_expected_checkout', 'Expected gross and tax must be supplied together.');
  if (hasType && !hasGross) throw new FeeError('invalid_expected_checkout', 'A tax override requires the paired authoritative checkout gross and tax.');
  let grossMinor, taxMinor;
  if (hasGross) {
    try { grossMinor = minor(intent.expectedGrossMinor,'expected gross').toString(); taxMinor = minor(intent.expectedTaxMinor,'expected tax').toString(); }
    catch (error) { throw new FeeError('invalid_expected_checkout', error.message); }
    if (grossMinor === '0') throw new FeeError('invalid_expected_checkout', 'The authoritative checkout gross must be positive.');
    if (BigInt(taxMinor) > BigInt(grossMinor)) throw new FeeError('invalid_expected_checkout', 'Expected tax cannot exceed expected gross.');
  }
  if (hasType && !['inclusive','exclusive'].includes(intent.taxTreatment)) {
    throw new FeeError('invalid_expected_checkout', 'override_tax_type must be inclusive or exclusive.');
  }
  return {grossMinor,taxMinor,taxTreatment:hasType ? intent.taxTreatment : undefined};
}

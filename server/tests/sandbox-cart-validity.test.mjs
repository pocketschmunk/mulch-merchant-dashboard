import test from 'node:test';
import assert from 'node:assert/strict';
import { validatedSandboxQuoteRevalidation, sandboxCartPaymentInValidity, effectiveSandboxQuoteExpiresAt } from '../src/sandbox-cart-validity.js';

const original = Date.parse('2026-12-02T21:19:19.434Z');
const checked = original + 60000;
const now = checked + 700000;
function fixture() {
  const quote = { id: '11111111-1111-4111-8111-111111111111', store_id: '22222222-2222-4222-8222-222222222222',
    owner_id: '33333333-3333-4333-8333-333333333333', quote_hash: 'a'.repeat(64), expires_at: new Date(original), redacted_at: null };
  const proof = { version: 1, quoteId: quote.id, quoteHash: quote.quote_hash, accountId: 'biz_offlineChild',
    originalExpiresAt: new Date(original).toISOString(), checkedAt: new Date(checked).toISOString(), expiresAt: new Date(checked + 600000).toISOString() };
  const cart = { quote_id: quote.id, quote_hash: quote.quote_hash, store_id: quote.store_id, owner_id: quote.owner_id,
    account_id: proof.accountId, payment_flow: 'merchant-v1', cart_input_ciphertext: 'v1.synthetic', redacted_at: null,
    pay_started_at: new Date(original - 60000), buyer_expires_at: new Date(checked + 7200000), order_data: { preserved: true, sandboxQuoteRevalidation: proof } };
  return { cart, quote, proof };
}

test('strict DB interval accepts exact proof and only original OR new window, never gap', () => {
  const { cart, quote, proof } = fixture();
  assert.deepEqual(validatedSandboxQuoteRevalidation(cart, quote, now), proof);
  assert.equal(effectiveSandboxQuoteExpiresAt(cart, quote, now), proof.expiresAt);
  for (const time of [original - 60000, original, checked, checked + 600000]) assert.equal(sandboxCartPaymentInValidity(cart, quote, time, now), true);
  for (const time of [original - 60001, original + 1, checked - 1, checked + 600001, now + 1]) assert.equal(sandboxCartPaymentInValidity(cart, quote, time, now), false);
});

test('malformed proofs cannot authorize late native paidAt or change effective expiry', () => {
  const badProofs = [null, [], {}, { extra: true }, { version: '1' }, { quoteId: '44444444-4444-4444-8444-444444444444' },
    { quoteHash: 'b'.repeat(64) }, { accountId: 'biz_otherChild' }, { originalExpiresAt: new Date(original + 1).toISOString() },
    { checkedAt: new Date(original - 1).toISOString() }, { checkedAt: '2026-02-30T21:20:00.000Z' },
    { checkedAt: '2026-12-02T21:20:19Z' }, { checkedAt: '2026-12-02T21:20:19.434+00:00' },
    { expiresAt: new Date(checked + 599999).toISOString() }, { expiresAt: new Date(checked + 600001).toISOString() }];
  for (const patch of badProofs) {
    const { cart, quote, proof } = fixture();
    cart.order_data.sandboxQuoteRevalidation = patch === null || Array.isArray(patch) ? patch : { ...proof, ...patch };
    if (patch && Object.keys(patch).length === 0) cart.order_data.sandboxQuoteRevalidation = {};
    assert.equal(validatedSandboxQuoteRevalidation(cart, quote, now), null, JSON.stringify(patch));
    assert.equal(sandboxCartPaymentInValidity(cart, quote, checked, now), false);
    assert.equal(sandboxCartPaymentInValidity(cart, quote, original, now), true);
    assert.equal(effectiveSandboxQuoteExpiresAt(cart, quote, now), new Date(original).toISOString());
  }
  const { cart, quote } = fixture();
  delete cart.order_data.sandboxQuoteRevalidation.accountId;
  assert.equal(validatedSandboxQuoteRevalidation(cart, quote, now), null);
});

test('exact row bindings, redaction, buyer cap and nonfuture checkedAt fail closed', () => {
  for (const mutate of [
    ({ cart }) => { cart.buyer_expires_at = new Date(checked + 599999); },
    ({ cart }) => { cart.pay_started_at = new Date(original + 1); },
    ({ cart }) => { cart.payment_flow = 'parent-v1'; },
    ({ cart }) => { cart.account_id = 'biz_ErfFBxmtTYn871'; cart.order_data.sandboxQuoteRevalidation.accountId = cart.account_id; },
    ({ cart }) => { cart.cart_input_ciphertext = null; },
    ({ cart }) => { cart.redacted_at = new Date(); },
    ({ cart }) => { cart.order_data = []; },
    ({ cart }) => { cart.order_data.redacted = true; },
    ({ quote }) => { quote.redacted_at = new Date(); },
    ({ quote }) => { quote.store_id = 'foreign'; },
    ({ quote }) => { quote.owner_id = 'foreign'; },
    ({ quote }) => { quote.quote_hash = 'b'.repeat(64); },
    ({ quote }) => { quote.expires_at = new Date(original + 1); },
  ]) {
    const f = fixture(); mutate(f);
    assert.equal(validatedSandboxQuoteRevalidation(f.cart, f.quote, now), null);
    assert.equal(sandboxCartPaymentInValidity(f.cart, f.quote, checked, now), false);
  }
  const { cart, quote } = fixture();
  assert.equal(validatedSandboxQuoteRevalidation(cart, quote, checked - 1), null);
});

test('legacy/no-proof original window remains valid without buyer expiry or renewal claims', () => {
  const { cart, quote } = fixture();
  cart.payment_flow = 'parent-v1'; cart.account_id = 'biz_ErfFBxmtTYn871'; cart.order_data = null;
  cart.cart_input_ciphertext = null; cart.buyer_expires_at = new Date(original - 1000);
  assert.equal(sandboxCartPaymentInValidity(cart, quote, original, now), true);
  assert.equal(sandboxCartPaymentInValidity(cart, quote, original + 1, now), false);
  assert.equal(validatedSandboxQuoteRevalidation(cart, quote, now), null);
});

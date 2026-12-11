import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createCustomerOffersApi, customerAcceptanceCanSubmit, parseCustomerOfferRoute, parseCustomerOfferToken, validateCustomerAcceptance, CUSTOMER_UPSELLS_CONSENT_VERSION } from '../src/lib/customer-upsells';

const origin = 'https://merchant.example.test', token = 'A'.repeat(43);
function prepared() {
  const id = randomUUID();
  return { acceptance: { id, kind: 'post_purchase', state: 'prepared', offerId: randomUUID(), expiresAt: new Date(Date.now() + 600000).toISOString(), consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION },
    token, requiresExplicitAcceptance: true, trueOneClick: false, externallyVerified: false, requiresBuyerConfirmationToken: true,
    checkoutUrl: `${origin}/customer-offers/acceptances/${id}#token=${token}`,
    billing: { email: 'buyer@example.test', name: 'Buyer', address: { country: 'US', state: 'CA', postal_code: '94105', city: 'Fixture City', line1: 'TEST ADDRESS' } },
    checkout: { status: 'prepared', checkout: { id: randomUUID(), storeName: 'Fixture Store', currency: 'usd', paymentAccountId: 'biz_TestOnly',
      grossMinor: 650, taxMinor: 50, shippingMinor: 100, subtotalMinor: 500, discountMinor: 0, expiresAt: new Date(Date.now() + 600000).toISOString(),
      items: [{ variantId: 'gid://shopify/ProductVariant/12', quantity: 1, title: 'Additional item', unitPriceMinor: 500, lineTotalMinor: 500 }] } } };
}
test('exact public page and fragment parsers never accept payment-return query authority', () => {
  const id = randomUUID();
  assert.deepEqual(parseCustomerOfferRoute(`/customer-offers/acceptances/${id}`), { kind: 'acceptances', id });
  assert.equal(parseCustomerOfferRoute(`/customer-offers/acceptances/${id}?paid=true`), null);
  assert.equal(parseCustomerOfferRoute(`/customer-offers/checkouts/${id}/pay`), null);
  assert.equal(parseCustomerOfferToken(`#token=${token}`), token);
  assert.throws(() => parseCustomerOfferToken(`#token=${token}&paid=true`));
});
test('strict response validation rejects true-one-click claims, foreign child URLs and shopper-entered money', () => {
  const raw = prepared(); const value = validateCustomerAcceptance(raw, origin);
  assert.equal(customerAcceptanceCanSubmit(value), true);
  for (const mutate of [(v: typeof raw) => { v.trueOneClick = true; }, (v: typeof raw) => { v.checkoutUrl = `https://foreign.example.test/customer-offers/acceptances/${v.acceptance.id}#token=${token}`; },
    (v: typeof raw) => { v.checkout.checkout.grossMinor = -1; }, (v: typeof raw) => { v.acceptance.consentVersion = 'fake-consent'; }]) {
    const invalid = structuredClone(raw); mutate(invalid); assert.throws(() => validateCustomerAcceptance(invalid, origin));
  }
  value.acceptance.state = 'unknown'; assert.equal(customerAcceptanceCanSubmit(value), false);
  value.acceptance.state = 'prepared'; value.acceptance.expiresAt = new Date(Date.now() - 1).toISOString(); assert.equal(customerAcceptanceCanSubmit(value), false);
});
test('accept sends explicit consent, immutable quoted total and NEW token, with bearer only in a header', async () => {
  const raw = prepared(), value = validateCustomerAcceptance(raw, origin); let requests = 0;
  const api = createCustomerOffersApi((async (path, init) => {
    requests++; assert.equal(path, `/api/customer-upsells/acceptances/${value.acceptance.id}/accept`);
    assert.equal(init?.credentials, 'omit'); assert.equal(init?.redirect, 'error'); assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.equal((init?.headers as Record<string, string>)['X-Mulch-Upsell-Token'], token);
    assert.deepEqual(JSON.parse(String(init?.body)), { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION, expectedGrossMinor: '650', confirmationToken: 'ctok_FreshCard' });
    return new Response(JSON.stringify(raw), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch, origin);
  await assert.rejects(api.accept(value)); assert.equal(requests, 0);
  await api.accept(value, 'ctok_FreshCard'); assert.equal(requests, 1);
});
test('failed network calls are not retried and do not expose provider errors', async () => {
  const raw = prepared(), value = validateCustomerAcceptance(raw, origin); let calls = 0;
  const api = createCustomerOffersApi((async () => { calls++; return new Response('secret provider error', { status: 503 }); }) as typeof fetch, origin);
  await assert.rejects(api.accept(value, 'ctok_FreshCard'), /Do not submit another payment/); assert.equal(calls, 1);
});

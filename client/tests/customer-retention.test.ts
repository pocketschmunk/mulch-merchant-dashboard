import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createCustomerOffersApi, validateCustomerAcceptance, customerAcceptanceCanSubmit, CUSTOMER_UPSELLS_CONSENT_VERSION } from '../src/lib/customer-upsells';

const origin = 'https://merchant.example.test', token = 'R'.repeat(43), csrf = 'C'.repeat(43);
function retention() { return { acceptance: { id: randomUUID(), kind: 'retention', state: 'prepared', offerId: randomUUID(),
  expiresAt: new Date(Date.now()+600000).toISOString(), consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION }, token,
  externallyVerified: false, trueOneClick: false, requiresExplicitAcceptance: true, localControlled: true,
  requiresGenuineBuyerSignIn: true, paymentMode: 'none', discountPercent: 15,
  terms: '15% goods discount for one next cycle only. Original recurring authorization is unchanged.', retentionTermsHash: 'a'.repeat(64),
  retentionPricing: { goodsMinor: '850', shippingMinor: '100', taxMinor: '76', grossMinor: '1026', discountMinor: '150', taxMode: 'exclusive' } }; }

test('controlled retention validates explicit immutable terms and exact goods/shipping/tax total', () => {
  const raw = retention(), value = validateCustomerAcceptance(raw, origin);
  assert.equal(customerAcceptanceCanSubmit(value), true); assert.equal(value.retentionPricing?.grossMinor, '1026');
  for (const mutate of [(v: ReturnType<typeof retention>)=>{v.retentionTermsHash='fake';},
    (v: ReturnType<typeof retention>)=>{v.retentionPricing.grossMinor='1027';},
    (v: ReturnType<typeof retention>)=>{v.retentionPricing.shippingMinor='-1';},
    (v: ReturnType<typeof retention>)=>{v.retentionPricing.taxMode='guess';}]) {
    const bad=structuredClone(raw);mutate(bad);assert.throws(()=>validateCustomerAcceptance(bad,origin));
  }
});
test('retention acceptance sends displayed total and terms hash, genuine customer CSRF, no payment/card identifiers', async () => {
  const raw=retention(),value=validateCustomerAcceptance(raw,origin),calls:string[]=[];
  const api=createCustomerOffersApi((async (path,init)=>{
    calls.push(String(path));assert.equal(init?.credentials,'same-origin');
    if(String(path).endsWith('/customer-session'))return new Response(JSON.stringify({authenticated:true,csrfToken:csrf,expiresAt:raw.acceptance.expiresAt}),{headers:{'Content-Type':'application/json'}});
    assert.equal((init?.headers as Record<string,string>)['X-Mulch-Customer-CSRF'],csrf);
    assert.deepEqual(JSON.parse(String(init?.body)),{accepted:true,consentVersion:CUSTOMER_UPSELLS_CONSENT_VERSION,
      expectedGrossMinor:'1026',retentionTermsHash:'a'.repeat(64)});
    return new Response(JSON.stringify({...raw,acceptance:{...raw.acceptance,state:'pending'}}),{headers:{'Content-Type':'application/json'}});
  }) as typeof fetch,origin);
  const result=await api.accept(value);assert.equal(result.acceptance.state,'pending');assert.equal(calls.length,2);
  assert.equal(customerAcceptanceCanSubmit(result),false);
});

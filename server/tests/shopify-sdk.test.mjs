import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvider, SHOP_QUERY } from '../src/shopify-provider.js';

const SHOP = 'mulch-integration-test.myshopify.com';
const TOKEN = 'synthetic-sdk-token-not-a-real-credential';
function response(body, status = 200, version = '2026-10') {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'X-Shopify-API-Version': version } });
}
async function mockedFetch(handler, work) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await work(); }
  finally { globalThis.fetch = original; }
}

test('installed official SDK sends only the allowlisted versioned query and preserves response data/cost', async () => {
  const provider = createProvider({ clientId: 'synthetic-client-id', secret: 'synthetic-client-secret' });
  let calls = 0;
  await mockedFetch(async (url, init) => {
    calls++;
    assert.equal(url, `https://${SHOP}/admin/api/2026-10/graphql.json`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(init.body), { query: SHOP_QUERY, variables: {} });
    return response({ data: { shop: { id: 'gid://shopify/Shop/1', myshopifyDomain: SHOP } }, extensions: { cost: { requestedQueryCost: 1, actualQueryCost: 1, throttleStatus: { currentlyAvailable: 1000, restoreRate: 100 } } } });
  }, async () => {
    const data = await provider.read(SHOP, TOKEN, SHOP_QUERY, {}, Date.now() + 10000);
    assert.equal(data.shop.id, 'gid://shopify/Shop/1');
  });
  assert.equal(calls, 1);
});

test('installed SDK network revocation and API-version fall-forward fail closed without raw errors', async () => {
  const provider = createProvider({ clientId: 'synthetic-client-id', secret: 'synthetic-client-secret' });
  await mockedFetch(async () => response({ errors: 'synthetic-raw-private-provider-message' }, 401), async () => {
    await assert.rejects(provider.read(SHOP, TOKEN, SHOP_QUERY, {}, Date.now() + 10000), error => error.code === 'shopify_reauthorization_required' && !error.message.includes('synthetic-raw'));
  });
  await mockedFetch(async () => response({ data: { shop: {} } }, 200, '2027-01'), async () => {
    await assert.rejects(provider.read(SHOP, TOKEN, SHOP_QUERY, {}, Date.now() + 10000), error => error.code === 'shopify_provider_unavailable');
  });
});

test('installed SDK GraphQL errors cannot be mistaken for successful empty snapshots', async () => {
  const provider = createProvider({ clientId: 'synthetic-client-id', secret: 'synthetic-client-secret' });
  await mockedFetch(async () => response({ data: { products: null }, errors: [{ message: 'synthetic-private-schema-error', extensions: { code: 'ACCESS_DENIED' } }] }), async () => {
    await assert.rejects(provider.read(SHOP, TOKEN, SHOP_QUERY, {}, Date.now() + 10000), error => error.code === 'shopify_provider_unavailable' && !error.message.includes('schema-error'));
  });
});


test('documented nullable financial status preserves a whitelisted order record', async () => {
  const { orderRecord } = await import('../src/shopify-provider.js');
  const money = amount => ({ shopMoney: { amount, currencyCode: 'USD' } });
  const record = orderRecord({ id: 'gid://shopify/Order/2', name: '#synthetic-null-status', createdAt: '2026-11-28T20:00:00.000Z', updatedAt: '2026-11-28T20:00:00.000Z', currencyCode: 'USD',
    displayFinancialStatus: null, displayFulfillmentStatus: 'UNFULFILLED', currentTotalPriceSet: money('12.34'), currentSubtotalPriceSet: money('11.00'), currentTotalTaxSet: money('1.34') });
  assert.equal(record.displayFinancialStatus, null);
  assert.equal(record.currentTotalPrice.amount, '12.34');
  assert.equal(record.source, 'shopify-read-only');
  assert.equal(record.mulchPaymentVerified, false);
});

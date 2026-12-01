import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandboxShopifyOrders, SANDBOX_ORDER_CONTRACT as C, SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY } from '../src/sandbox-shopify-orders.js';
import { nativeShopifyDiagnostic, safeShopifyDiagnostic, sandboxShopifyDiagnosticMessage } from '../src/sandbox-shopify-diagnostics.js';

const PRIVATE = 'synthetic-private-token-and-customer@example.invalid';
const intent = () => ({ shop: C.shop, shopId: C.shopId, token: PRIVATE, checkoutId: '21e35542-3137-4b1f-87f5-3ad1240f06d8', deadline: Date.now() + 10000 });
const identity = { data: { shop: { id: C.shopId, myshopifyDomain: C.shop, currencyCode: 'USD' }, currentAppInstallation: { accessScopes: [{ handle: 'read_products' }, { handle: 'write_orders' }] } } };
const response = (body, status = 200, version = C.apiVersion) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'X-Shopify-API-Version': version } });
async function mockFetch(handler, work) {
  const prior = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await work(); } finally { globalThis.fetch = prior; }
}

test('diagnostic formatter returns only known stages/codes/fields/scopes and never raw provider content', () => {
  const d = nativeShopifyDiagnostic({ errors: { graphQLErrors: [{ message: `Access denied for fulfillments field. Required access: read_merchant_managed_fulfillment_orders. ${PRIVATE}`, path: ['orders', 'nodes', 0, 'fulfillments'], extensions: { code: 'ACCESS_DENIED', token: PRIVATE }, customer: PRIVATE }] } }, 'lookup', { httpStatus: 200, token: PRIVATE });
  assert.deepEqual(d, { stage: 'lookup', reason: 'graphql_rejected', httpStatus: 200, providerCode: 'ACCESS_DENIED', field: 'fulfillments', requiredScopes: ['read_merchant_managed_fulfillment_orders'] });
  const text = sandboxShopifyDiagnosticMessage({ code: 'sandbox_shopify_unavailable', message: PRIVATE, details: { ...d, token: PRIVATE, raw: PRIVATE } });
  assert.match(text, /order lookup.*ACCESS_DENIED.*fulfillments/);
  assert.equal(text.includes(PRIVATE), false);
  assert.deepEqual(safeShopifyDiagnostic({ stage: PRIVATE, reason: PRIVATE, providerCode: PRIVATE, field: PRIVATE, httpStatus: PRIVATE, requiredScopes: [PRIVATE] }), {});
  assert.deepEqual(safeShopifyDiagnostic(null), {});
  assert.equal(sandboxShopifyDiagnosticMessage({ code: PRIVATE, details: d }), '');
});

test('protected Order data denial is classified without returning the provider message', () => {
  const d = nativeShopifyDiagnostic({ errors: [{ message: `Your app is not approved to access the Order object. ${PRIVATE}`, path: ['orders'], extensions: { code: 'ACCESS_DENIED' } }] }, 'lookup');
  assert.equal(d.reason, 'protected_data_denied');
  assert.equal(JSON.stringify(d).includes(PRIVATE), false);
});

test('installed SDK lookup denial reports native stage and safe code; it never dispatches orderCreate', async () => {
  let requests = 0;
  await mockFetch(async (_, init) => {
    requests++;
    const { query } = JSON.parse(init.body);
    if (query === SANDBOX_IDENTITY_QUERY) return response(identity);
    assert.equal(query, SANDBOX_ORDER_RECONCILE_QUERY);
    return response({ data: { orders: null }, errors: [{ message: `Access denied for orders field. ${PRIVATE}`, path: ['orders'], extensions: { code: 'ACCESS_DENIED' } }] });
  }, async () => {
    await assert.rejects(createSandboxShopifyOrders().reconcile(intent()), e => {
      assert.equal(e.code, 'sandbox_shopify_unavailable');
      assert.deepEqual(e.details, { stage: 'lookup', reason: 'graphql_rejected', httpStatus: 200, providerCode: 'ACCESS_DENIED', field: 'orders' });
      assert.equal(JSON.stringify(e).includes(PRIVATE), false);
      return true;
    });
  });
  assert.equal(requests, 2);
});

test('installed SDK HTTP rejection and version guard retain safe reasons without retry', async t => {
  for (const [name, makeResponse, expected] of [
    ['HTTP', () => response({ raw: PRIVATE }, 401), { reason: 'http_rejected', httpStatus: 401 }],
    ['version', () => response(identity, 200, '2027-01'), { reason: 'api_version_unverified', httpStatus: 200 }],
  ]) await t.test(name, async () => {
    let requests = 0;
    await mockFetch(async () => { requests++;return makeResponse(); }, async () => {
      await assert.rejects(createSandboxShopifyOrders().reconcile(intent()), e => {
        assert.equal(e.details.stage, 'identity');
        assert.equal(e.details.reason, expected.reason);
        assert.equal(e.details.httpStatus, expected.httpStatus);
        assert.equal(JSON.stringify(e).includes(PRIVATE), false);
        return true;
      });
    });
    assert.equal(requests, 1);
  });
});

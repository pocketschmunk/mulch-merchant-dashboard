import test from 'node:test';
import assert from 'node:assert/strict';
import { safeOrderValidationMessage, safeShopifyDiagnostic, sandboxShopifyDiagnosticMessage } from '../src/sandbox-shopify-diagnostics.js';
import { createSandboxShopifyOrders, SANDBOX_ORDER_CONTRACT as C, SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY, SANDBOX_ORDER_CREATE_MUTATION } from '../src/sandbox-shopify-orders.js';

const TOKEN = 'synthetic-private-token-for-this-fixture';
const identity = { data: { shop: { id: C.shopId, myshopifyDomain: C.shop, currencyCode: 'USD' }, currentAppInstallation: { accessScopes: [{ handle: 'write_orders' }] } } };
const intent = () => ({ shop: C.shop, shopId: C.shopId, token: TOKEN, checkoutId: '21e35542-3137-4b1f-87f5-3ad1240f06d8', deadline: Date.now() + 10000 });
const response = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Shopify-API-Version': C.apiVersion } });

test('fixed-order validation text retains the cause and scrubs credentials, URLs, email and long numbers', () => {
  const raw = `Order cannot be created: the test gateway is invalid. ${TOKEN} ${encodeURIComponent(TOKEN)} shpat_syntheticExampleSecret12345 password=syntheticPassword visitor@example.invalid https://user:password@example.invalid/path?token=secret 4242 4242 4242 4242 +1 (555) 010-1234\n`;
  const clean = safeOrderValidationMessage(raw, TOKEN);
  assert.match(clean, /Order cannot be created: the test gateway is invalid/);
  for (const secret of [TOKEN, 'shpat_syntheticExampleSecret12345', 'syntheticPassword', 'visitor@example.invalid', 'user:password', 'token=secret', '4242 4242', '010-1234']) assert.equal(clean.includes(secret), false);
  assert.equal(clean.includes('\n'), false);
  assert.ok(clean.length <= 1024);
});

test('token redaction precedes truncation and over-bound messages are not partially returned', () => {
  const raw = 'Validation failed. '.repeat(55) + TOKEN;
  const clean = safeOrderValidationMessage(raw, TOKEN);
  assert.equal(clean.includes(TOKEN), false);
  assert.equal(clean.includes(TOKEN.slice(0, 12)), false);
  assert.ok(clean.length <= 1024);
  assert.equal(safeOrderValidationMessage('x'.repeat(8193) + TOKEN, TOKEN), 'Validation message exceeded the safe size bound.');
  assert.equal(safeOrderValidationMessage(null, TOKEN), '');
});

test('validation text is allowed only in the native create user-errors diagnostic', () => {
  for (const value of [{ stage: 'lookup', reason: 'user_errors' }, { stage: 'create', reason: 'transport_failed' }, {}]) {
    assert.equal(Object.hasOwn(safeShopifyDiagnostic({ ...value, validationMessage: 'Order cannot be created.' }), 'validationMessage'), false);
  }
  const details = safeShopifyDiagnostic({ stage: 'create', reason: 'user_errors', providerCode: 'INVALID', field: 'order', validationMessage: 'Order cannot be created. visitor@example.invalid', raw: TOKEN });
  assert.match(details.validationMessage, /Order cannot be created/);
  assert.equal(JSON.stringify(details).includes('visitor@example.invalid'), false);
  assert.equal(JSON.stringify(details).includes(TOKEN), false);
  assert.match(sandboxShopifyDiagnosticMessage({ code: 'sandbox_shopify_rejected', details }), /INVALID.*field order.*validation: Order cannot be created/);
});

test('installed SDK native null-order rejection retains scrubbed message and never retries mutation', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_, init) => {
    calls++;
    const body = JSON.parse(init.body);
    if (body.query === SANDBOX_IDENTITY_QUERY) return response(identity);
    if (body.query === SANDBOX_ORDER_RECONCILE_QUERY) return response({ data: { orders: { nodes: [], pageInfo: { hasNextPage: false } } } });
    assert.equal(body.query, SANDBOX_ORDER_CREATE_MUTATION);
    assert.equal(body.variables.order.test, true);
    assert.equal(body.variables.order.transactions[0].gateway, C.gateway);
    return response({ data: { orderCreate: { order: null, userErrors: [{ code: 'INVALID', field: ['order'], message: `Order cannot be created because a validation rule rejected it. ${TOKEN} visitor@example.invalid` }] } } });
  };
  try {
    await assert.rejects(createSandboxShopifyOrders().create(intent()), error => {
      assert.equal(error.code, 'sandbox_shopify_rejected');
      assert.equal(error.details.noCreation, true);
      assert.equal(error.details.providerCode, 'INVALID');
      assert.equal(error.details.field, 'order');
      assert.match(error.details.validationMessage, /Order cannot be created because a validation rule rejected it/);
      assert.equal(JSON.stringify(error).includes(TOKEN), false);
      assert.equal(JSON.stringify(error).includes('visitor@example.invalid'), false);
      assert.match(sandboxShopifyDiagnosticMessage(error), /validation rule rejected it/);
      return true;
    });
    assert.equal(calls, 3);
  } finally { globalThis.fetch = original; }
});

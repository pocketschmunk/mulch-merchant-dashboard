import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSandboxShopifyOrders, sandboxCheckoutReference, sandboxCheckoutOrderTag, SANDBOX_ORDER_CONTRACT as C,
  SANDBOX_IDENTITY_QUERY, SANDBOX_ORDER_RECONCILE_QUERY, SANDBOX_ORDER_CREATE_MUTATION,
} from '../src/sandbox-shopify-orders.js';

const TOKEN = 'synthetic-sandbox-token-not-a-real-credential';
const CHECKOUT_ID = '7b2eaf68-c485-4359-81f0-3b81e10e8e82';
const REF = sandboxCheckoutReference(CHECKOUT_ID);
const TAG = sandboxCheckoutOrderTag(CHECKOUT_ID);
const OTHER_CHECKOUT_ID = '7b2eaf68-c485-4359-81f0-3b81e10e8e83';
const intent = overrides => ({ shop: C.shop, shopId: C.shopId, token: TOKEN, checkoutId: CHECKOUT_ID, deadline: Date.now() + 15000, ...overrides });
const money = amount => ({ shopMoney: { amount, currencyCode: 'USD' }, presentmentMoney: { amount, currencyCode: 'USD' } });
function identity(scopes = ['read_products', 'read_orders', 'write_orders']) {
  return { data: { shop: { id: C.shopId, myshopifyDomain: C.shop, currencyCode: 'USD' }, currentAppInstallation: { accessScopes: scopes.map(handle => ({ handle })) } } };
}
function order(overrides = {}) {
  return {
    id: 'gid://shopify/Order/12345', test: true, currencyCode: 'USD', presentmentCurrencyCode: 'USD',
    sourceIdentifier: REF, tags: ['mulch-whop-sandbox', TAG], displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
    taxesIncluded: false, requiresShipping: false, cancelledAt: null, fulfillments: [],
    totalPriceSet: money('10.00'), subtotalPriceSet: money('10.0'), totalTaxSet: money('0'),
    currentTotalPriceSet: money('10'), currentSubtotalPriceSet: money('10.000'), currentTotalTaxSet: money('0.00'),
    lineItems: { nodes: [{ title: C.title, quantity: 1, currentQuantity: 1, requiresShipping: false, taxable: false,
      isGiftCard: false, variant: null, originalUnitPriceSet: money('10.00') }], pageInfo: { hasNextPage: false } },
    transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money('10.00') }],
    ...overrides,
  };
}
const found = (nodes = [], hasNextPage = false) => ({ data: { orders: { nodes, pageInfo: { hasNextPage } } } });
const created = node => ({ data: { orderCreate: { userErrors: [], order: node } } });
function harness({ shopResult = identity(), lookupResult = found(), mutationResult = created(order()), handler } = {}) {
  const calls = []; const configurations = [];
  const adapter = createSandboxShopifyOrders({ transportFactory: async (config, context) => {
    configurations.push({ config, context });
    assert.equal(config.storeDomain, C.shop);
    assert.equal(config.apiVersion, '2026-10');
    assert.equal(config.accessToken, TOKEN);
    assert.equal(config.retries, 0);
    assert.equal(typeof config.customFetchApi, 'function');
    assert.equal(typeof config.logger, 'function');
    assert.ok(context.signal instanceof AbortSignal);
    return { request: async (query, options) => {
      calls.push({ query, options });
      assert.equal(options.retries, 0);
      if (handler) return handler(query, options, context);
      if (query === SANDBOX_IDENTITY_QUERY) return shopResult;
      if (query === SANDBOX_ORDER_RECONCILE_QUERY) return lookupResult;
      if (query === SANDBOX_ORDER_CREATE_MUTATION) return mutationResult;
      throw new Error('Unexpected operation');
    } };
  } });
  return { adapter, calls, configurations };
}
const mutations = calls => calls.filter(call => call.query === SANDBOX_ORDER_CREATE_MUTATION);
function safeCode(code, extra = () => true) {
  return err => err.code === code && !JSON.stringify(err).includes(TOKEN)
    && !JSON.stringify(err).includes('synthetic-private') && !err.message.includes('synthetic-private') && extra(err);
}

test('parent contract returns a normalized top-level test order and sends only the fixed no-money mutation', async () => {
  const privateNode = order({ email: 'synthetic-private@example.invalid', name: 'synthetic-private-name', customer: { id: 'synthetic-private-customer' }, note: 'synthetic-private-note' });
  const h = harness({ mutationResult: created(privateNode) });
  const result = await h.adapter.create(intent({ paymentId: 'pay_sandboxSynthetic' }));
  assert.equal(result.test, true);
  assert.equal(result.id, 'gid://shopify/Order/12345');
  assert.equal(result.name, 'Sandbox order 12345');
  assert.equal(result.total, '10.00');
  assert.equal(result.reference, REF);
  assert.equal(result.shopId, C.shopId);
  assert.equal(result.currencyCode, 'USD');
  assert.deepEqual(result.totalPrice, { amount: '10.00', currencyCode: 'USD' });
  assert.deepEqual(result.subtotalPrice, result.totalPrice);
  assert.deepEqual(result.currentTotalPrice, result.totalPrice);
  assert.deepEqual(result.totalTax, { amount: '0.00', currencyCode: 'USD' });
  assert.equal(result.noMoney, true);
  assert.equal(result.mulchPaymentVerified, false);
  assert.equal(result.shopifyFulfillmentVerified, false);
  assert.equal(JSON.stringify(result).includes('synthetic-private'), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(JSON.stringify(result).includes(CHECKOUT_ID), false);
  assert.equal(JSON.stringify(result).includes('pay_sandboxSynthetic'), false);
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.calls[0].options.variables, {});
  assert.deepEqual(h.calls[1].options.variables, { query: `tag:${TAG} OR tag:${REF} OR source_identifier:${REF}` });
  const vars = mutations(h.calls)[0].options.variables;
  assert.deepEqual(vars, {
    order: {
      test: true, currency: 'USD', presentmentCurrency: 'USD', financialStatus: 'PAID', taxesIncluded: false,
      sourceIdentifier: REF, tags: ['mulch-whop-sandbox', TAG],
      lineItems: [{ title: C.title, quantity: 1, priceSet: money('10.00'), requiresShipping: false, taxable: false, giftCard: false }],
      transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money('10.00') }],
    },
    options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: 'BYPASS' },
  });
  assert.equal(JSON.stringify(vars).includes(CHECKOUT_ID), false);
  assert.equal(/customer|billingAddress|shippingAddress|email|phone|receiptJson|paymentDetails/.test(SANDBOX_ORDER_CREATE_MUTATION), false);
  assert.equal(/idempotent|idempotencyKey/.test(SANDBOX_ORDER_CREATE_MUTATION), false);
});

test('deterministic UUID-based references are stable, distinct, bounded, and non-injectable', () => {
  assert.equal(sandboxCheckoutReference(CHECKOUT_ID), REF);
  assert.match(REF, /^mulch-sandbox-checkout-[0-9a-f]{64}$/);
  assert.notEqual(sandboxCheckoutReference('7b2eaf68-c485-4359-81f0-3b81e10e8e83'), REF);
  for (const bad of ['', 'tag:paid OR test:false', 'person@example.invalid', CHECKOUT_ID.toUpperCase(), null]) {
    assert.throws(() => sandboxCheckoutReference(bad), safeCode('sandbox_shopify_input_invalid'));
  }
});

test('checkout order tags use a stable distinct 24-hex reference digest within both tag length limits', () => {
  assert.equal(sandboxCheckoutOrderTag(CHECKOUT_ID), TAG);
  assert.match(TAG, /^mulch-sbx-[0-9a-f]{24}$/);
  assert.equal(TAG, `mulch-sbx-${REF.slice('mulch-sandbox-checkout-'.length, 'mulch-sandbox-checkout-'.length + 24)}`);
  assert.equal(TAG.length, 34);
  assert.ok(TAG.length <= 40);
  assert.ok(TAG.length <= 55);
  assert.notEqual(sandboxCheckoutOrderTag(OTHER_CHECKOUT_ID), TAG);
  assert.equal(sandboxCheckoutOrderTag(OTHER_CHECKOUT_ID), sandboxCheckoutOrderTag(OTHER_CHECKOUT_ID));
  assert.equal(REF.length, 87);
  assert.notEqual(TAG, REF);
});

test('rejects caller shop, money, item, customer and transport overrides before any factory invocation', async t => {
  const cases = [
    { shop: 'other.myshopify.com' }, { shop: `https://${C.shop}` }, { shopId: 'gid://shopify/Shop/1' },
    { amount: '11.00' }, { amount: 10 }, { currencyCode: 'EUR' }, { price: '10.00' },
    { lineItems: [{ title: 'other', quantity: 2 }] }, { test: false }, { customer: { id: 'synthetic-private' } },
    { shippingAddress: {} }, { gateway: 'shopify_payments' }, { apiVersion: 'latest' }, { retry: true },
    { token: 'with space' }, { checkoutId: 'not-a-uuid' }, { deadline: 'tomorrow' },
    { paymentId: 'synthetic-private@example.invalid' }, { paymentId: 'pay_bad_id' },
  ];
  for (const [index, overrides] of cases.entries()) await t.test(`invalid input ${index}`, async () => {
    let calls = 0;
    const adapter = createSandboxShopifyOrders({ transportFactory: () => { calls++; throw new Error('Must not be reached'); } });
    await assert.rejects(adapter.create(intent(overrides)), safeCode('sandbox_shopify_input_invalid'));
    assert.equal(calls, 0);
  });
  for (const key of ['shop', 'shopId', 'token', 'checkoutId', 'deadline']) {
    const value = intent(); delete value[key];
    const h = harness();
    await assert.rejects(h.adapter.create(value), safeCode('sandbox_shopify_input_invalid'));
    assert.equal(h.calls.length, 0);
  }
});

test('wrong remote domain/GID/currency fails identity before lookup or mutation', async t => {
  for (const [key, value] of [['id', 'gid://shopify/Shop/99'], ['myshopifyDomain', 'other.myshopify.com'], ['currencyCode', 'EUR']]) await t.test(key, async () => {
    const data = identity(); data.data.shop[key] = value;
    const h = harness({ shopResult: data });
    await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_identity_invalid'));
    assert.equal(h.calls.length, 1);
    assert.equal(mutations(h.calls).length, 0);
  });
});

test('new creation requires actual write_orders while reconciliation works with existing reads', async () => {
  const h = harness({ shopResult: identity(['read_products', 'read_orders']) });
  await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_scope_required'));
  assert.equal(h.calls.length, 1);
  assert.equal(await h.adapter.reconcile(intent()), null);
  assert.equal(mutations(h.calls).length, 0);
  const writeOnly = harness({ shopResult: identity(['write_orders']), lookupResult: found([order()]) });
  assert.equal((await writeOnly.adapter.reconcile(intent())).test, true);
  const noReads = harness({ shopResult: identity(['read_products']) });
  await assert.rejects(noReads.adapter.reconcile(intent()), safeCode('sandbox_shopify_scope_required'));
});

test('userErrors with null order is safe known no-creation rejection; never retried', async () => {
  const h = harness({ mutationResult: { data: { orderCreate: { order: null, userErrors: [{ field: ['synthetic-private-field'], message: 'synthetic-private-customer-data' }] } } } });
  await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_rejected', err => err.status === 422 && err.details.noCreation === true && err.details.userErrorCount === 1 && err.details.reference === REF));
  assert.equal(mutations(h.calls).length, 1);
});

test('ambiguous mutation network/GraphQL/partial/invalid responses are uncertain with no retry', async t => {
  const cases = [
    () => { throw new Error(`synthetic-private-network-error ${TOKEN}`); },
    () => ({ errors: { networkStatusCode: 503, message: 'synthetic-private-network-response' } }),
    () => ({ errors: { networkStatusCode: 429, message: 'synthetic-private-throttle' } }),
    () => ({ errors: [{ message: 'synthetic-private-graphql' }], ...created(order()) }),
    () => ({ data: { orderCreate: { order: order(), userErrors: [{ message: 'synthetic-private-partial' }] } } }),
    () => ({ data: { orderCreate: { order: null, userErrors: [] } } }),
    () => ({ data: { orderCreate: { order: order() } } }),
    () => ({ data: { orderCreate: { order: null, userErrors: [null] } } }),
    () => ({ data: { orderCreate: { order: null, userErrors: [{ field: 10, message: 'synthetic-private-malformed' }] } } }),
    () => null,
  ];
  for (const [index, result] of cases.entries()) await t.test(`uncertain ${index}`, async () => {
    const h = harness({ handler: query => query === SANDBOX_IDENTITY_QUERY ? identity() : query === SANDBOX_ORDER_RECONCILE_QUERY ? found() : result() });
    await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_uncertain', err => err.details.uncertain === true && err.details.reference === REF && !err.details.noCreation));
    assert.equal(mutations(h.calls).length, 1);
  });
});

test('explicit reconciliation after an uncertain creation never emits a second mutation even when no match is visible', async () => {
  let visible = false;
  const h = harness({ handler: query => {
    if (query === SANDBOX_IDENTITY_QUERY) return identity();
    if (query === SANDBOX_ORDER_RECONCILE_QUERY) return found(visible ? [order()] : []);
    throw new Error('synthetic-private-lost-after-write');
  } });
  await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_uncertain'));
  assert.equal(await h.adapter.reconcile(intent()), null);
  assert.equal(mutations(h.calls).length, 1);
  visible = true;
  const recovered = await h.adapter.reconcile(intent());
  assert.equal(recovered.test, true);
  assert.equal(recovered.reference, REF);
  assert.equal(mutations(h.calls).length, 1);
});

test('one matching reconciliation and initial preflight reuse the normalized order without creation', async () => {
  const h = harness({ lookupResult: found([order()]) });
  const recovered = await h.adapter.reconcile(intent());
  assert.equal(recovered.id, 'gid://shopify/Order/12345');
  assert.deepEqual(await h.adapter.create(intent()), recovered);
  assert.equal(mutations(h.calls).length, 0);
});

test('legacy full-reference tags still reconcile with the unchanged full sourceIdentifier', async () => {
  const h = harness({ lookupResult: found([order({ tags: ['mulch-whop-sandbox', REF] })]) });
  const recovered = await h.adapter.reconcile(intent());
  assert.equal(recovered.reference, REF);
  assert.deepEqual(h.calls[1].options.variables, { query: `tag:${TAG} OR tag:${REF} OR source_identifier:${REF}` });
  assert.deepEqual(await h.adapter.create(intent()), recovered);
  assert.equal(mutations(h.calls).length, 0);
});

test('a matching short tag cannot reconcile a different full sourceIdentifier or allow creation', async () => {
  const h = harness({ lookupResult: found([order({ sourceIdentifier: sandboxCheckoutReference(OTHER_CHECKOUT_ID) })]) });
  await assert.rejects(h.adapter.reconcile(intent()), safeCode('sandbox_shopify_conflict'));
  await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_conflict'));
  assert.equal(mutations(h.calls).length, 0);
});

test('multiple matching orders or remaining pages fail duplicate without any mutation', async t => {
  for (const [index, result] of [found([order(), order({ id: 'gid://shopify/Order/12346' })]), found([order()], true)].entries()) await t.test(String(index), async () => {
    const h = harness({ lookupResult: result });
    await assert.rejects(h.adapter.reconcile(intent()), safeCode('sandbox_shopify_duplicate'));
    await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_duplicate'));
    assert.equal(mutations(h.calls).length, 0);
  });
});

test('wrong proof fails closed: reconciliation conflicts and returned mutation proof stays uncertain', async t => {
  const badNodes = [
    order({ test: false }), order({ currencyCode: 'EUR' }), order({ presentmentCurrencyCode: 'EUR' }),
    order({ totalPriceSet: money('11.00') }), order({ subtotalPriceSet: money('9.99') }), order({ totalTaxSet: money('0.01') }),
    order({ currentTotalPriceSet: money('0.00') }), order({ currentSubtotalPriceSet: money('9.99') }), order({ currentTotalTaxSet: money('0.01') }),
    order({ totalPriceSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' }, presentmentMoney: { amount: '10.00', currencyCode: 'EUR' } } }),
    order({ sourceIdentifier: 'different' }), order({ tags: ['mulch-whop-sandbox'] }), order({ tags: [TAG] }), order({ displayFinancialStatus: 'PENDING' }),
    order({ displayFulfillmentStatus: 'FULFILLED' }), order({ fulfillments: [{ id: 'gid://shopify/Fulfillment/1' }] }),
    order({ requiresShipping: true }), order({ taxesIncluded: true }), order({ cancelledAt: '2026-11-29T21:00:00Z' }),
    order({ lineItems: { nodes: [], pageInfo: { hasNextPage: false } } }),
    ...['title', 'quantity', 'currentQuantity', 'requiresShipping', 'taxable', 'variant', 'isGiftCard'].map(key => {
      const node = order(); node.lineItems.nodes[0][key] = { title: 'wrong item', quantity: 2, currentQuantity: 0, requiresShipping: true, taxable: true, variant: { id: 'gid://shopify/ProductVariant/1' }, isGiftCard: true }[key]; return node;
    }),
    ...['test', 'kind', 'status', 'gateway'].map(key => { const node = order(); node.transactions[0][key] = { test: false, kind: 'AUTHORIZATION', status: 'FAILURE', gateway: 'shopify_payments' }[key]; return node; }),
    order({ transactions: [] }), order({ transactions: [order().transactions[0], order().transactions[0]] }),
    ...['1e1', '10.01', '-10', 10, '010.00', '10.000000001'].map(amount => order({ totalPriceSet: money(amount) })),
  ];
  for (const [index, bad] of badNodes.entries()) await t.test(`bad proof ${index}`, async () => {
    const reads = harness({ lookupResult: found([bad]) });
    await assert.rejects(reads.adapter.reconcile(intent()), safeCode('sandbox_shopify_conflict'));
    assert.equal(mutations(reads.calls).length, 0);
    const writes = harness({ mutationResult: created(bad) });
    await assert.rejects(writes.adapter.create(intent()), safeCode('sandbox_shopify_uncertain'));
    assert.equal(mutations(writes.calls).length, 1);
  });
});

test('identity/read errors do not imply an empty successful lookup and never dispatch a mutation', async () => {
  const h = harness({ lookupResult: { data: { orders: null }, errors: { graphQLErrors: [{ message: 'synthetic-private-denied' }] } } });
  await assert.rejects(h.adapter.create(intent()), safeCode('sandbox_shopify_unavailable'));
  assert.equal(mutations(h.calls).length, 0);
  const malformed = harness({ lookupResult: { data: { orders: { nodes: [], pageInfo: {} } } } });
  await assert.rejects(malformed.adapter.reconcile(intent()), safeCode('sandbox_shopify_unavailable'));
});

test('expired input deadline rejects before transport; a hung transport factory is bounded and aborts', async () => {
  const h = harness();
  await assert.rejects(h.adapter.create(intent({ deadline: Date.now() - 1 })), safeCode('sandbox_shopify_deadline'));
  assert.equal(h.calls.length, 0);
  let signal;
  const adapter = createSandboxShopifyOrders({ transportFactory: (_, context) => { signal = context.signal; return new Promise(() => {}); } });
  await assert.rejects(adapter.reconcile(intent({ deadline: Date.now() + 40 })), safeCode('sandbox_shopify_deadline'));
  assert.equal(signal.aborted, true);
});

test('mutation timeout returns uncertain and aborts without a hidden retry', async () => {
  let signal;
  const h = harness({ handler: (query, _, context) => {
    if (query === SANDBOX_IDENTITY_QUERY) return identity();
    if (query === SANDBOX_ORDER_RECONCILE_QUERY) return found();
    signal = context.signal;
    return new Promise(() => {});
  } });
  await assert.rejects(h.adapter.create(intent({ deadline: Date.now() + 100 })), safeCode('sandbox_shopify_uncertain'));
  assert.equal(signal.aborted, true);
  assert.equal(mutations(h.calls).length, 1);
});

function response(body, status = 200, version = '2026-10') {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...(version ? { 'X-Shopify-API-Version': version } : {}) } });
}
async function mockedFetch(handler, work) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await work(); } finally { globalThis.fetch = original; }
}

test('installed official SDK uses only the pinned URL, passed token, redirect rejection and fixed mutation variables', async () => {
  let calls = 0;
  await mockedFetch(async (url, init) => {
    calls++;
    assert.equal(url, `https://${C.shop}/admin/api/2026-10/graphql.json`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(new Headers(init.headers).get('X-Shopify-Access-Token'), TOKEN);
    const body = JSON.parse(init.body);
    if (body.query === SANDBOX_IDENTITY_QUERY) return response(identity());
    if (body.query === SANDBOX_ORDER_RECONCILE_QUERY) {
      assert.deepEqual(body.variables, { query: `tag:${TAG} OR tag:${REF} OR source_identifier:${REF}` });
      return response(found());
    }
    assert.equal(body.query, SANDBOX_ORDER_CREATE_MUTATION);
    assert.equal(body.variables.order.test, true);
    assert.equal(body.variables.order.sourceIdentifier, REF);
    assert.deepEqual(body.variables.order.tags, ['mulch-whop-sandbox', TAG]);
    assert.equal(body.variables.order.transactions[0].test, true);
    assert.equal(body.variables.options.inventoryBehaviour, 'BYPASS');
    return response(created(order()));
  }, async () => {
    const result = await createSandboxShopifyOrders().create(intent());
    assert.equal(result.test, true);
    assert.equal(result.transaction.status, 'SUCCESS');
  });
  assert.equal(calls, 3);
});

test('installed SDK mutation 429/503/network failure/version fall-forward/malformed/oversized response never retries', async t => {
  const failures = [
    () => response({ errors: 'synthetic-private-throttle' }, 429),
    () => response({ errors: 'synthetic-private-service' }, 503),
    () => { throw new Error('synthetic-private-network'); },
    () => response(created(order()), 200, '2027-01'),
    () => response(created(order()), 200, null),
    () => new Response('synthetic-private-not-json', { status: 200, headers: { 'Content-Type': 'application/json', 'X-Shopify-API-Version': '2026-10' } }),
    () => response({ ...created(order()), extra: 'x'.repeat(270000) }),
  ];
  for (const [index, failure] of failures.entries()) await t.test(`SDK uncertain ${index}`, async () => {
    let mutationsSent = 0;
    await mockedFetch(async (_, init) => {
      const { query } = JSON.parse(init.body);
      if (query === SANDBOX_IDENTITY_QUERY) return response(identity());
      if (query === SANDBOX_ORDER_RECONCILE_QUERY) return response(found());
      mutationsSent++;
      return failure();
    }, async () => {
      await assert.rejects(createSandboxShopifyOrders().create(intent()), safeCode('sandbox_shopify_uncertain'));
    });
    assert.equal(mutationsSent, 1);
  });
});

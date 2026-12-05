import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError, storePath } from '../src/lib/api';
import type { Requester } from '../src/lib/api';
import {
  canRefreshShopifySales, createShopifySalesScope, hasShopifySalesImport, invalidateShopifySalesScope,
  isCurrentShopifySales, isShopifySalesStale, matchesShopifySalesScope, runShopifySales, salesAmount,
  salesMoney, shopifySalesPage, shouldRequestShopifySales, SHOPIFY_SALES_UNKNOWN,
  validateShopifySales, validateShopifySalesStatus,
} from '../src/lib/shopifySales';
import type { ShopifySalesCurrency, ShopifySalesDTO, ShopifySalesOrder, ShopifySalesScope, ShopifySalesStatus } from '../src/lib/shopifySales';
import { ShopifySales, ShopifySalesOrdersTable, ShopifySalesPanel } from '../src/pages/ShopifySales';

// All data is fixture-only; no production, Shopify or browser requests are made by these tests.
const store = { id: 'sales-fixture-store', shopDomain: 'sales-fixture.myshopify.com' };
const now = Date.parse('2026-12-04T20:00:00.000Z');
const freshTime = '2026-12-04T20:00:00.000Z';
const oldTime = '2026-12-04T19:50:00.000Z';
const status: ShopifySalesStatus = {
  configured: true, connected: true, status: 'connected', shopDomain: store.shopDomain,
  apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60,
  sync: { state: 'completed', lastSyncedAt: oldTime, products: 0, orders: 1 },
};
const order: ShopifySalesOrder = {
  id: 'gid://shopify/Order/fixture1', name: '#SALES-FIXTURE-1', createdAt: '2026-12-03T18:00:00.000Z',
  updatedAt: '2026-12-03T19:00:00.000Z', currencyCode: 'EUR', displayFinancialStatus: 'PARTIALLY_REFUNDED',
  displayFulfillmentStatus: 'UNFULFILLED', currentTotalPrice: { amount: '112.50', currencyCode: 'EUR' },
  currentSubtotalPrice: { amount: '100.00', currencyCode: 'EUR' }, currentTotalTax: { amount: '7.50', currencyCode: 'EUR' },
  source: 'shopify-read-only', mulchPaymentVerified: false, shopifyFulfillmentVerified: false,
  test: false, cancelledAt: null, totalReceived: { amount: '120.00', currencyCode: 'EUR' },
  totalRefunded: { amount: '7.50', currencyCode: 'EUR' }, currentShippingPrice: { amount: '5.00', currencyCode: 'EUR' },
  currentTotalDiscounts: { amount: '10.00', currencyCode: 'EUR' },
};
const group: ShopifySalesCurrency = {
  currencyCode: 'EUR', orders: 3, ordersWithPayments: 2, currentTotal: '300.25', subtotal: '250.00', tax: '30.25',
  shipping: '20.00', discounts: '15.00', received: '350.50', refunded: '25.00', netReceived: '325.50', averageReceived: '175.25',
};
function sales(overrides: Partial<ShopifySalesDTO> = {}): ShopifySalesDTO {
  return { ...status, storeId: store.id, source: 'shopify-read-only',
    coverage: { windowDays: 60, maxOrders: 1000, fullHistory: false, partial: false }, items: [order],
    summary: { importedOrders: 5, liveOrders: 3, testOrders: 1, unclassifiedOrders: 1, cancelledOrders: 1, currencies: [group] },
    ...overrides };
}
const fresh = () => sales({ sync: { ...status.sync, lastSyncedAt: freshTime } });
const html = (value: ShopifySalesDTO | null, props: Partial<React.ComponentProps<typeof ShopifySalesPanel>> = {}) =>
  renderToStaticMarkup(<ShopifySalesPanel store={store} sales={value} {...props} />);
type Call = { path: string; options?: { method?: string; csrf?: string; body?: unknown } };
function sequenceApi(responses: unknown[], calls: Call[] = []): Requester {
  let index = 0;
  return async <T,>(path: string, options?: Call['options']): Promise<T> => {
    calls.push({ path, options });
    assert.ok(path.startsWith(`/api/stores/${store.id}/shopify/`), 'Only selected-store application API paths');
    assert.ok(index < responses.length, `Unexpected extra request ${path}`);
    const response = responses[index++];
    if (response instanceof Error) throw response;
    return response as T;
  };
}
function activeScope(api: Requester): ShopifySalesScope {
  const scope = createShopifySalesScope(store, api, 'fixture-csrf'); scope.active = true; return scope;
}
const run = (scope: ShopifySalesScope, overrides: Partial<Parameters<typeof runShopifySales>[1]> = {}) =>
  runShopifySales(scope, { reason: 'initial', visible: () => true, current: () => scope, clock: () => now, ...overrides });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

 test('DTO validates selected store/read-only identity and preserves exact server summaries without deriving them from items', () => {
  const dto = validateShopifySales(sales(), store);
  assert.equal(dto.summary.currencies[0].received, '350.50');
  assert.equal(dto.summary.importedOrders, 5);
  assert.equal(dto.items.length, 1);
  assert.equal(dto.items[0].totalReceived?.amount, '120.00');
  for (const field of ['storeId', 'shopDomain', 'source'] as const) {
    assert.throws(() => validateShopifySales({ ...sales(), [field]: 'foreign' }, store), /identity did not match/);
    const missing = { ...sales() } as Record<string, unknown>; delete missing[field];
    assert.throws(() => validateShopifySales(missing, store), /identity did not match/);
  }
  assert.equal(validateShopifySalesStatus(status, store), status, 'POST status need not include sales/storeId/source');
  assert.throws(() => validateShopifySalesStatus({ ...status, source: 'verified-fee-ledger' }, store), /identity did not match/);
});

test('malformed basic status, coverage, rows and currency summaries fail closed', () => {
  for (const value of [null, [], {}, { ...sales(), configured: 'true' }, { ...sales(), sync: { state: 'completed' } },
    { ...sales(), coverage: { windowDays: 365, maxOrders: 1000, fullHistory: true, partial: false } },
    { ...sales(), coverage: { ...sales().coverage, partial: 'false' } }, { ...sales(), items: {} },
    { ...sales(), summary: { ...sales().summary, liveOrders: -1 } },
    { ...sales(), items: [{ ...order, source: 'verified-fee-ledger' }] },
    { ...sales(), items: [{ ...order, test: 'false' }] },
    { ...sales(), items: [{ ...order, totalReceived: { amount: 'NaN', currencyCode: 'EUR' } }] },
    { ...sales(), items: [{ ...order, createdAt: 'not-a-date' }] },
    { ...sales(), items: [order, order] },
    { ...sales(), items: Array.from({ length: 1001 }, (_, i) => ({ ...order, id: String(i) })) },
    { ...sales(), summary: { ...sales().summary, currencies: [{ ...group, received: 350.50 }] } },
    { ...sales(), summary: { ...sales().summary, currencies: [{ ...group, currencyCode: 'usd' }] } }]) {
    assert.throws(() => validateShopifySales(value, store), /malformed|identity/);
  }
});

test('legacy missing payment/test/cancellation projections are unknown, never zero or falsely classified as live', () => {
  const legacy = { ...order }; delete legacy.test; delete legacy.cancelledAt; delete legacy.totalReceived;
  delete legacy.totalRefunded; delete legacy.currentShippingPrice; delete legacy.currentTotalDiscounts;
  const legacyGroup = { ...group } as Record<string, unknown>;
  for (const field of ['ordersWithPayments', 'received', 'refunded', 'netReceived', 'averageReceived', 'shipping', 'discounts']) delete legacyGroup[field];
  const dto = validateShopifySales({ ...sales(), items: [legacy], summary: { ...sales().summary, currencies: [legacyGroup] } }, store);
  assert.equal(dto.summary.currencies[0].received, null);
  assert.equal(dto.summary.currencies[0].ordersWithPayments, null);
  const markup = html(dto, { showOrders: true });
  assert.match(markup, /Not reported \/ Refresh required/);
  assert.doesNotMatch(markup, /EUR 0(?:\.00)?<|No \(live\)|Not cancelled/);
  assert.equal(salesMoney(null), SHOPIFY_SALES_UNKNOWN);
  assert.equal(salesAmount(undefined, 'USD'), SHOPIFY_SALES_UNKNOWN);
  assert.equal(salesAmount('0.00', 'JPY'), 'JPY 0.00', 'Explicit reported zero stays zero');
  assert.equal(salesAmount('900719925474099312345.67', 'EUR'), 'EUR 900719925474099312345.67');
});

test('SSR displays authoritative aggregation, multiple currencies and honest non-settlement coverage', () => {
  const usd = { ...group, currencyCode: 'USD', received: '900719925474099312345.67', netReceived: '900719925474099312320.67' };
  const dto = sales({ coverage: { windowDays: 60, maxOrders: 1000, fullHistory: false, partial: true },
    summary: { ...sales().summary, currencies: [group, usd] } });
  const markup = html(dto);
  for (const text of ['EUR · non-test Shopify sales', 'USD · non-test Shopify sales', 'EUR 350.50', 'EUR 325.50',
    'EUR 300.25', 'EUR 250.00', 'EUR 30.25', 'EUR 20.00', 'EUR 15.00', 'EUR 175.25',
    'USD 900719925474099312345.67', 'rolling 60-day order-creation window', '1,000 imported orders',
    'not a lifetime sales report', 'Partial coverage', 'Last successful sync', oldTime, 'not settled Whop cash',
    'Mulch fee', 'processor deduction', 'no records are added to that ledger', 'no currency is converted to USD']) assert.ok(markup.includes(text), text);
  assert.doesNotMatch(markup, /EUR 120.00|\$350\.50|#SALES-FIXTURE-1/);
});

test('before a successful import, connect link is fixed and no live zero metrics are claimed', () => {
  const never = sales({ connected: false, status: 'unconnected', sync: { state: 'never', lastSyncedAt: null, products: 0, orders: 0 },
    items: [], summary: { importedOrders: 0, liveOrders: 0, testOrders: 0, unclassifiedOrders: 0, cancelledOrders: 0, currencies: [] } });
  for (const value of [null, never]) {
    const markup = html(value, { showOrders: true });
    assert.match(markup, /href="\/dashboard\/settings\/shopify"/);
    assert.match(markup, /No successful Shopify sales import yet/);
    assert.match(markup, /Missing import evidence is not zero sales/);
    assert.doesNotMatch(markup, /class="metric"|<strong>0<\/strong>|#SALES-FIXTURE/);
  }
  const mismatched = html(sales({ storeId: 'other-store' }), { showOrders: true });
  assert.match(mismatched, /identity did not match/); assert.doesNotMatch(mismatched, /EUR 350.50|#SALES-FIXTURE/);
});

test('a confirmed successful empty import shows only reported counts, not made-up currency-zero balances', () => {
  const empty = sales({ items: [], summary: { importedOrders: 0, liveOrders: 0, testOrders: 0, unclassifiedOrders: 0, cancelledOrders: 0, currencies: [] } });
  const markup = html(empty, { showOrders: true });
  assert.match(markup, /<strong>0<\/strong>/); assert.match(markup, /No currency summary reported/);
  assert.match(markup, /No imported orders in this snapshot/); assert.doesNotMatch(markup, /EUR 0|USD 0|No successful Shopify sales import yet/);
});

test('all imported orders have accessible page-two navigation and no silent 50-row truncation', () => {
  const items = Array.from({ length: 101 }, (_, i) => ({ ...order, id: String(i), name: `#PAGE-FIXTURE-${i + 1}` }));
  const first = shopifySalesPage(items, 1), second = shopifySalesPage(items, 2), third = shopifySalesPage(items, 3);
  assert.equal(first.items.length, 50); assert.equal(second.items.length, 50); assert.equal(third.items.length, 1);
  assert.deepEqual([...first.items, ...second.items, ...third.items], items);
  assert.equal(second.start, 51); assert.equal(second.end, 100); assert.equal(second.total, 101);
  assert.equal(second.hasPrevious, true); assert.equal(second.hasNext, true);
  assert.equal(shopifySalesPage(items, 999).page, 3); assert.equal(shopifySalesPage(items, -1).page, 1);
  assert.equal(shopifySalesPage(items, NaN).page, 1); assert.equal(shopifySalesPage([], 2).start, 0);
  const markup = renderToStaticMarkup(<ShopifySalesOrdersTable items={items} page={2} />);
  assert.match(markup, /Showing 51–100 of 101 imported orders/); assert.match(markup, /Page 2 of 3/);
  assert.match(markup, /aria-label="Shopify imported order pagination"/);
  assert.match(markup, /aria-label="Previous page of Shopify orders">Previous/);
  assert.match(markup, /aria-label="Next page of Shopify orders">Next/);
  assert.match(markup, /#PAGE-FIXTURE-51/); assert.match(markup, /#PAGE-FIXTURE-100/);
  assert.doesNotMatch(markup, /#PAGE-FIXTURE-50<|#PAGE-FIXTURE-101<|first 50/);
});

test('order table shows reported statuses/test/cancellation/payment details without contact fields', () => {
  const privateOrder = { ...order, test: true, cancelledAt: '2026-12-04T12:00:00.000Z',
    customer: { name: 'PRIVATE-NAME', email: 'PRIVATE-EMAIL', phone: 'PRIVATE-PHONE' }, address: 'PRIVATE-ADDRESS' };
  const markup = renderToStaticMarkup(<ShopifySalesOrdersTable items={[privateOrder]} />);
  for (const text of ['Order reference', 'Financial status', 'Cancellation', 'Received', 'Refunded', 'Tax',
    'Shipping', 'Discounts', 'Fulfillment', 'PARTIALLY_REFUNDED', 'UNFULFILLED', 'Yes', '2026-12-04', 'EUR 120.00', 'EUR 7.50']) assert.ok(markup.includes(text), text);
  assert.doesNotMatch(markup, /PRIVATE-|mailto:|tel:/);
});

test('render identity and captured generation guard store/domain/API/CSRF changes and cleanup', () => {
  const api = sequenceApi([]), scope = activeScope(api);
  assert.equal(matchesShopifySalesScope(scope, store, api, 'fixture-csrf'), true);
  assert.equal(matchesShopifySalesScope(scope, { ...store, id: 'other' }, api, 'fixture-csrf'), false);
  assert.equal(matchesShopifySalesScope(scope, { ...store, shopDomain: 'other.myshopify.com' }, api, 'fixture-csrf'), false);
  assert.equal(matchesShopifySalesScope(scope, store, sequenceApi([]), 'fixture-csrf'), false);
  assert.equal(matchesShopifySalesScope(scope, store, api, 'new-session-csrf'), false);
  assert.equal(isCurrentShopifySales(scope, scope, 0), true);
  scope.generation++; assert.equal(isCurrentShopifySales(scope, scope, 0), false);
  const replacement = activeScope(api); assert.equal(isCurrentShopifySales(replacement, scope, 1), false);
  invalidateShopifySalesScope(scope); assert.equal(isCurrentShopifySales(scope, scope, 2), false);
});

test('hidden, fresh, pending, stopped and unconfirmed scopes cannot initiate automatic requests', async () => {
  const calls: Call[] = [], scope = activeScope(sequenceApi([], calls));
  await run(scope, { visible: () => false }); assert.equal(calls.length, 0); assert.equal(scope.initialized, false);
  assert.equal(shouldRequestShopifySales(scope, 'auto', true, now), true, 'Deferred initial GET on visibility return');
  scope.initialized = true; scope.snapshot = sales(); scope.connectionConfirmed = false;
  assert.equal(shouldRequestShopifySales(scope, 'auto', true, now), false);
  scope.connectionConfirmed = true; scope.nextAutoAt = now + 1;
  assert.equal(shouldRequestShopifySales(scope, 'auto', true, now), false);
  scope.nextAutoAt = now; scope.snapshot = fresh();
  assert.equal(shouldRequestShopifySales(scope, 'auto', true, now), false);
  scope.snapshot = sales(); scope.pending = true;
  assert.equal(shouldRequestShopifySales(scope, 'manual', true, now), false);
  scope.pending = false; scope.stopped = true;
  assert.equal(shouldRequestShopifySales(scope, 'initial', true, now), false);
  assert.equal(isShopifySalesStale(fresh(), now + 59_999), false);
  assert.equal(isShopifySalesStale(fresh(), now + 60_000), true);
  assert.equal(hasShopifySalesImport(sales({ sync: { ...status.sync, lastSyncedAt: null } })), false);
});

test('stale initial load performs precisely GET → CSRF POST empty body → GET sales snapshot', async () => {
  const calls: Call[] = [], updatedStatus = { ...status, sync: { ...status.sync, lastSyncedAt: freshTime } };
  const scope = activeScope(sequenceApi([sales(), updatedStatus, fresh()], calls));
  await run(scope);
  assert.deepEqual(calls, [
    { path: storePath(store.id, 'shopify/sales'), options: undefined },
    { path: storePath(store.id, 'shopify/sales-refresh'), options: { method: 'POST', csrf: 'fixture-csrf', body: {} } },
    { path: storePath(store.id, 'shopify/sales'), options: undefined },
  ]);
  assert.equal(scope.snapshot?.sync.lastSyncedAt, freshTime); assert.equal(scope.error, ''); assert.equal(scope.pending, false);
});

test('fresh successful GET only, and a never-imported connected store can import automatically', async () => {
  const calls: Call[] = [], scope = activeScope(sequenceApi([fresh()], calls)); await run(scope);
  assert.equal(calls.length, 1);
  const never = sales({ sync: { ...status.sync, state: 'never', lastSyncedAt: null }, items: [] });
  const firstCalls: Call[] = [], first = activeScope(sequenceApi([never, { ...status, sync: fresh().sync }, fresh()], firstCalls));
  await run(first); assert.equal(firstCalls.length, 3); assert.equal(hasShopifySalesImport(first.snapshot), true);
});

test('unconnected, revoked, unconfigured, server-busy and explicitly canSync=false never POST', async () => {
  for (const blocked of [sales({ connected: false, status: 'unconnected' }), sales({ status: 'revoked' }),
    sales({ configured: false }), sales({ sync: { ...status.sync, state: 'running' } }), sales({ canSync: false })]) {
    const calls: Call[] = [], scope = activeScope(sequenceApi([blocked], calls));
    assert.equal(canRefreshShopifySales(blocked), false); await run(scope, { reason: 'manual' });
    assert.equal(calls.length, 1); assert.equal(scope.message, '');
  }
});

test('HTTP 200 with sync.error still GETs preserved sales and never reports success', async () => {
  const failedStatus = { ...status, sync: { ...status.sync, state: 'error', error: 'Shopify bounded import failed.' } };
  const calls: Call[] = [], scope = activeScope(sequenceApi([sales(), failedStatus, sales()], calls));
  await run(scope, { reason: 'manual' });
  assert.equal(calls.length, 3); assert.equal(scope.snapshot?.summary.currencies[0].received, '350.50');
  assert.match(scope.error, /bounded import failed/); assert.equal(scope.message, '');
  const markup = html(scope.snapshot, { error: scope.error });
  assert.match(markup, /role="alert"/); assert.match(markup, /Previously saved data/); assert.match(markup, /EUR 350.50/);
  assert.doesNotMatch(markup, /successful bounded import/);
});

test('failed sync state/message also fails honestly, and a later sales GET failure preserves the prior snapshot', async () => {
  const calls: Call[] = [], scope = activeScope(sequenceApi([sales(),
    { ...status, sync: { ...status.sync, state: 'failed', message: 'Provider read failed.' } }, new Error('Saved sales read unavailable.')], calls));
  await run(scope, { reason: 'manual' });
  assert.equal(calls.length, 3); assert.equal(scope.snapshot?.items[0].id, order.id);
  assert.match(scope.error, /Provider read failed/); assert.match(scope.error, /Saved sales read unavailable/); assert.equal(scope.message, '');
});

test('generic errors have a full-minute retry guard, not focus/timer tight-loop retries', async () => {
  const calls: Call[] = [], scope = activeScope(sequenceApi([new Error('Temporary failure')], calls));
  scope.snapshot = sales(); scope.connectionConfirmed = true;
  await run(scope);
  await run(scope, { reason: 'auto' }); await run(scope, { reason: 'auto', clock: () => now + 59_999 });
  assert.equal(calls.length, 1); assert.equal(scope.pending, false); assert.match(scope.error, /Temporary failure/);
  assert.equal(shouldRequestShopifySales(scope, 'auto', true, now + 60_000), true);
});

test('401/402 stop all automatic requests, clear private data and do not retry within the old session', async () => {
  for (const httpStatus of [401, 402]) {
    const calls: Call[] = [], scope = activeScope(sequenceApi([new ApiError(httpStatus, 'access_lost', 'Access lost')], calls));
    scope.snapshot = sales(); scope.connectionConfirmed = true;
    await run(scope);
    assert.equal(scope.stopped, true); assert.equal(scope.snapshot, null); assert.equal(scope.connectionConfirmed, false);
    await run(scope, { reason: 'auto', clock: () => now + 120_000 }); await run(scope, { reason: 'manual' });
    assert.equal(calls.length, 1); assert.match(scope.error, /Access lost/);
  }
});

test('synchronous nonoverlap blocks simultaneous focus/interval/manual while initial GET is pending', async () => {
  const get = deferred<unknown>(), calls: Call[] = [];
  const api: Requester = async <T,>(path: string, options?: Call['options']) => { calls.push({ path, options }); return await get.promise as T; };
  const scope = activeScope(api); const pending = run(scope);
  assert.equal(scope.pending, true);
  await Promise.all([run(scope, { reason: 'manual' }), run(scope, { reason: 'auto' }), run(scope)]);
  assert.equal(calls.length, 1);
  get.resolve(fresh()); await pending;
  assert.equal(scope.pending, false); assert.equal(scope.snapshot?.storeId, store.id);
});

test('hidden tab after initial GET completion never initiates a bounded POST', async () => {
  const get = deferred<unknown>(); let visible = true; const calls: Call[] = [];
  const api: Requester = async <T,>(path: string) => { calls.push({ path }); return await get.promise as T; };
  const scope = activeScope(api); const pending = run(scope, { visible: () => visible });
  visible = false; get.resolve(sales()); await pending;
  assert.equal(calls.length, 1); assert.equal(scope.snapshot?.items.length, 1); assert.equal(scope.pending, false);
});

test('late GET from an old identity does not publish or start POST after store/session/API replacement', async () => {
  for (const replacementKind of ['store', 'csrf', 'api', 'cleanup', 'superseded'] as const) {
    const get = deferred<unknown>(), calls: Call[] = []; let published = 0;
    const api: Requester = async <T,>(path: string) => { calls.push({ path }); return await get.promise as T; };
    const scope = activeScope(api); let current = scope;
    const pending = run(scope, { current: () => current, onChange: () => { published++; } });
    const initialPublished = published;
    if (replacementKind === 'cleanup') invalidateShopifySalesScope(scope);
    else if (replacementKind === 'superseded') scope.generation++;
    else current = createShopifySalesScope(replacementKind === 'store' ? { ...store, id: 'new-store' } : store,
      replacementKind === 'api' ? sequenceApi([]) : api, replacementKind === 'csrf' ? 'new-session' : scope.csrf);
    get.resolve(sales()); await pending;
    assert.equal(calls.length, 1, replacementKind); assert.equal(published, initialPublished, replacementKind);
    assert.equal(scope.snapshot, null, replacementKind);
  }
});

test('late POST after cleanup does not GET sales or publish a false success', async () => {
  const post = deferred<unknown>(); const calls: Call[] = [];
  const api: Requester = async <T,>(path: string, options?: Call['options']) => {
    calls.push({ path, options });
    return (options?.method === 'POST' ? await post.promise : sales()) as T;
  };
  const scope = activeScope(api); const pending = run(scope);
  await Promise.resolve(); assert.equal(calls.length, 2);
  invalidateShopifySalesScope(scope); post.resolve({ ...status, sync: fresh().sync }); await pending;
  assert.equal(calls.length, 2); assert.equal(scope.message, ''); assert.equal(scope.snapshot?.sync.lastSyncedAt, oldTime);
});

test('mismatched or malformed refreshed response cannot replace saved snapshot', async () => {
  const calls: Call[] = [], scope = activeScope(sequenceApi([sales(), { ...status, sync: fresh().sync }, fresh().summary], calls));
  await run(scope, { reason: 'manual' });
  assert.equal(scope.snapshot?.summary.currencies[0].received, '350.50'); assert.match(scope.error, /identity|malformed/);
  assert.equal(scope.message, '');
});

test('SSR leaf makes no requests and starts with unconfirmed connection/no-data evidence', () => {
  let requests = 0;
  const api: Requester = async () => { requests++; throw new Error('SSR must not request APIs'); };
  const markup = renderToStaticMarkup(<ShopifySales store={store} api={api} csrf="fixture-csrf" showOrders />);
  assert.equal(requests, 0); assert.match(markup, /Not yet confirmed/); assert.match(markup, /Loading Shopify server sales evidence/);
  assert.match(markup, /href="\/dashboard\/settings\/shopify"/); assert.doesNotMatch(markup, /class="metric"|#SALES-FIXTURE/);
});

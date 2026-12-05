import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { orderRecord } from '../../server/src/shopify-provider.js';
import { summarizeShopifySales } from '../../server/src/shopify-sales.js';
import { validateShopifySales, shopifySalesPage } from '../src/lib/shopifySales';
import { ShopifySalesPanel } from '../src/pages/ShopifySales';

const store = { id: '69d08e17-d2ee-4707-a798-0eec9d5f6d67', shopDomain: 'fixture-sales.myshopify.com' };
const amount = (value: string) => ({ shopMoney: { amount: value, currencyCode: 'USD' } });
const reported = (id: number, testOrder = false) => orderRecord({
  id: `gid://shopify/Order/${id}`, name: `#FIXTURE-${id}`, createdAt: '2026-12-04T12:00:00Z', updatedAt: '2026-12-04T13:00:00Z',
  currencyCode: 'USD', displayFinancialStatus: 'PARTIALLY_REFUNDED', displayFulfillmentStatus: 'UNFULFILLED',
  test: testOrder, cancelledAt: null, currentTotalPriceSet: amount('90.50'), currentSubtotalPriceSet: amount('80.00'),
  currentTotalTaxSet: amount('5.50'), currentShippingPriceSet: amount('5.00'), currentTotalDiscountsSet: amount('10.00'),
  totalReceivedSet: amount('100.50'), totalRefundedSet: amount('10.00'), customer: { email: 'PRIVATE_FIXTURE_EMAIL' },
});
const metadata = (items: unknown[]) => ({
  configured: true, connected: true, status: 'connected', shopDomain: store.shopDomain, shopId: 'gid://shopify/Shop/123',
  apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60,
  merchantApp: { enabled: true, ready: true, saved: true, clientId: 'fixture-public-client-id',
    applicationUrl: 'https://merchant.example.test', callbackUrl: 'https://merchant.example.test/api/shopify/callback', scopes: ['read_products', 'read_orders'] },
  sync: { state: 'completed', lastSyncedAt: '2026-12-04T13:00:00Z', products: 1, orders: items.length, truncated: false }, items,
});

test('provider order projection → exact server sales → client validation/render preserves one source of truth', () => {
  const dto = validateShopifySales(summarizeShopifySales(metadata([reported(1), reported(2, true)]), store.id), store);
  assert.equal(dto.summary.liveOrders, 1); assert.equal(dto.summary.testOrders, 1);
  assert.equal(dto.summary.currencies[0].received, '100.50'); assert.equal(dto.summary.currencies[0].netReceived, '90.50');
  const html = renderToStaticMarkup(<ShopifySalesPanel store={store} sales={dto} showOrders />);
  for (const text of ['USD 100.50', 'USD 90.50', 'USD 10.00', '#FIXTURE-1', '#FIXTURE-2', 'PARTIALLY_REFUNDED', 'UNFULFILLED']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /PRIVATE_FIXTURE_EMAIL|Verified fee ledger|USD 80.50/);
});

test('server retains all imported rows and client pagination reaches the last record without adding test sales', () => {
  const dto = validateShopifySales(summarizeShopifySales(metadata(Array.from({ length: 51 }, (_, index) => reported(index + 1))), store.id), store);
  assert.equal(dto.items.length, 51); assert.equal(dto.summary.importedOrders, 51);
  const page = shopifySalesPage(dto.items, 2);
  assert.equal(page.items.length, 1); assert.equal(page.end, 51); assert.equal(page.hasPrevious, true); assert.equal(page.hasNext, false);
  const html = renderToStaticMarkup(<ShopifySalesPanel store={store} sales={dto} showOrders page={2} />);
  assert.ok(html.includes(page.items[0].name)); assert.match(html, /Showing 51–51 of 51/);
});

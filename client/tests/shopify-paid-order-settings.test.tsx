import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShopifyPanel } from '../src/pages/Shopify';
import type { ShopifyStatus } from '../src/types';
const origin = 'https://fixture.example.test';
const status: ShopifyStatus = { configured: true, connected: true, status: 'connected', shopDomain: 'fixture.myshopify.com',
  apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60, orderWriteRequested: true,
  merchantApp: { enabled: true, ready: true, saved: true, clientId: 'fixture-public-id', applicationUrl: origin,
    callbackUrl: `${origin}/api/shopify/callback`, scopes: ['read_products', 'read_orders', 'write_orders'] },
  sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 } };
const render = (current: ShopifyStatus) => renderToStaticMarkup(<ShopifyPanel shopDomain={current.shopDomain}
  view={{ status: current, products: null, orders: null, productsError: '', ordersError: '' }} />);

test('paid-order consent reuses the saved app and does not imply payment activation', () => {
  const html = render(status);
  for (const text of ['Update this store’s saved Shopify app', 'update that same app', 'write_orders',
    'awaiting Shopify consent', 'saved credentials', 'does not activate customer payments', 'separate durable queue']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Use a new, dedicated read-only app/);
});
test('granted paid-order scopes remove the stale permission warning', () => {
  const html = render({ ...status, scopes: ['read_products', 'read_orders', 'write_orders'],
    sync: { ...status.sync, state: 'error', message: 'Shopify must grant exactly read_products, read_orders and write_orders for paid-order recording.' } });
  assert.doesNotMatch(html, /awaiting Shopify consent|The saved app needs the reviewed paid-order permissions/);
});

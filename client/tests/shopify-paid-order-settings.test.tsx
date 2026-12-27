import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShopifyPanel } from '../src/pages/Shopify';
import type { ShopifyStatus } from '../src/types';
import { ShopifyWalkthroughDialog } from '../src/components/ShopifySetupWalkthrough';
import { shopifyWalkthroughSteps } from '../src/lib/shopify-walkthrough';
const origin = 'https://fixture.example.test';
const status: ShopifyStatus = { configured: true, connected: true, status: 'connected', shopDomain: 'fixture.myshopify.com',
  apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60, orderWriteRequested: true,
  merchantApp: { enabled: true, ready: true, saved: true, clientId: 'fixture-public-id', applicationUrl: origin,
    callbackUrl: `${origin}/api/shopify/callback`, scopes: ['read_products', 'read_orders', 'write_orders'] },
  sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 } };
const render = (current: ShopifyStatus) => renderToStaticMarkup(<ShopifyPanel shopDomain={current.shopDomain}
  view={{ status: current, products: null, orders: null, productsError: '', ordersError: '' }} />);
const renderGuide = (current: ShopifyStatus) => {
  const steps = shopifyWalkthroughSteps(current.merchantApp ?? null);
  return steps.map((_, index) => renderToStaticMarkup(<ShopifyWalkthroughDialog app={current.merchantApp ?? null} status={current} shopDomain={current.shopDomain} steps={steps} index={index} onClose={() => {}} onStep={() => {}} onAction={() => {}} />)).join('');
};
const scopeErrors = [
  'Shopify must grant read_products and write_orders for paid-order recording; write_orders includes read_orders.',
  'Shopify must grant exactly read_products, read_orders and write_orders for paid-order recording.',
  'Shopify must grant exactly read_products and read_orders.',
];
const validPaidGrants = [
  ['read_products', 'write_orders'],
  ['write_orders', 'read_products'],
  ['read_products', 'read_orders', 'write_orders'],
  ['read_products', 'write_orders', 'read_orders'],
  ['read_orders', 'read_products', 'write_orders'],
  ['read_orders', 'write_orders', 'read_products'],
  ['write_orders', 'read_products', 'read_orders'],
  ['write_orders', 'read_orders', 'read_products'],
  ['read_products', 'write_orders', 'read_all_orders'],
  ['read_products', 'read_orders', 'write_orders', 'read_all_orders'],
];

function assertReportedScopes(html: string, scopes: string[]) {
  assert.ok(html.includes(`<span>Granted permissions</span><span>${scopes.join(', ')}</span>`), 'Display the exact returned grant, without adding read_orders');
}

test('paid-order consent reuses the saved app and does not imply payment activation', () => {
  const html = render(status) + renderGuide(status);
  for (const text of ['Update this store’s saved Shopify app', 'Update that same app', 'write_orders',
    'awaiting Shopify consent', 'saved credentials', 'does not activate customer payments',
    'separately authorized payment testing', 'Only after explicit authorization']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Use a new, dedicated read-only app/);
});

test('canonical and explicit-read paid-order grants show real permissions without a consent warning', () => {
  for (const scopes of validPaidGrants) {
    const html = render({ ...status, scopes });
    assertReportedScopes(html, scopes);
    assert.match(renderGuide({ ...status, scopes }), /write_orders includes read_orders/);
    assert.doesNotMatch(html, /awaiting Shopify consent|The saved app needs the reviewed paid-order permissions|Shopify sync failed|Awaiting sync/);
  }
});

test('equivalent paid-order grants restore authorization for current and persisted scope errors', () => {
  for (const scopes of validPaidGrants) {
    for (const message of scopeErrors) {
      const html = render({ ...status, scopes, sync: { ...status.sync, state: 'error', message } });
      assertReportedScopes(html, scopes);
      assert.match(html, /Awaiting sync/);
      assert.match(html, /Connection restored; import not yet verified/);
      assert.doesNotMatch(html, /awaiting Shopify consent|The saved app needs the reviewed paid-order permissions|Shopify must grant|Shopify sync failed/);
    }
  }
});

test('missing, extra and duplicate paid-order grants do not restore authorization', () => {
  for (const scopes of [
    [], ['read_products'], ['write_orders'], ['read_products', 'read_orders'],
    ['read_products', 'write_orders', 'write_products'],
    ['read_products', 'read_orders', 'write_orders', 'read_customers'],
    ['read_products', 'write_orders', 'write_orders'],
    ['read_products', 'read_products', 'write_orders'],
    ['read_products', 'read_orders', 'write_orders', 'read_orders'],
  ]) {
      for (const message of scopeErrors) {
        const html = render({ ...status, scopes, sync: { ...status.sync, state: 'error', message } });
      assert.match(html, /The saved app needs the reviewed base paid-order permissions/);
        assert.match(html, /Shopify sync failed/);
        assert.ok(html.includes(message));
        assert.doesNotMatch(html, /Awaiting sync|Connection restored|Read-only authorization is valid/);
    }
  }
});

test('default mode restores only exact read-only grants and never treats writes as equivalent', () => {
  for (const orderWriteRequested of [undefined, false]) {
    for (const message of scopeErrors) {
      for (const scopes of [['read_products', 'read_orders'], ['read_orders', 'read_products']]) {
        const html = render({ ...status, orderWriteRequested, scopes, sync: { ...status.sync, state: 'error', message } });
        assertReportedScopes(html, scopes);
        assert.match(html, /Awaiting sync/);
        assert.doesNotMatch(html, /This app does not match the required read-only permissions|Shopify sync failed|Shopify must grant/);
      }
      for (const scopes of [
        ...validPaidGrants, ['read_products'], ['read_products', 'read_orders', 'read_orders'],
        ['read_products', 'read_orders', 'write_products'],
      ]) {
        const html = render({ ...status, orderWriteRequested, scopes, sync: { ...status.sync, state: 'error', message } });
        assert.match(html, /This app does not match the required read-only permissions/);
        assert.match(html, /Shopify sync failed/);
        assert.ok(html.includes(message));
        assert.doesNotMatch(html, /Awaiting sync|Connection restored|Read-only authorization is valid/);
      }
    }
  }
});

test('valid paid-order grants do not hide unrelated sync errors', () => {
  const html = render({ ...status, scopes: ['read_products', 'write_orders'],
    sync: { ...status.sync, state: 'error', message: 'Unexpected sync failure.' } });
  assert.match(html, /Shopify sync failed/);
  assert.match(html, /Unexpected sync failure\./);
  assert.doesNotMatch(html, /Awaiting sync|Connection restored/);
});

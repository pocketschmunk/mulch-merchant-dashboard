import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShopifyMerchantAppGuide, ShopifyPanel } from '../src/pages/Shopify';
import type { ShopifyStatus } from '../src/types';

// Synthetic, presentational fixtures only. No browser, API, provider or account calls.
const origin = 'https://onboarding-fixture.example.test';
const app: NonNullable<ShopifyStatus['merchantApp']> = {
  enabled: true, ready: true, saved: false, applicationUrl: origin,
  callbackUrl: `${origin}/api/shopify/callback`, scopes: ['read_products', 'read_orders'],
};
const status: ShopifyStatus = {
  configured: true, connected: false, status: 'unconnected', shopDomain: 'onboarding-fixture.myshopify.com',
  apiVersion: '2026-10', scopes: [...app.scopes], orderWindowDays: 60, merchantApp: app,
  sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 },
};
const guide = (current = app) => renderToStaticMarkup(<ShopifyMerchantAppGuide app={current} />);
const panel = (current = status) => renderToStaticMarkup(<ShopifyPanel shopDomain={current.shopDomain}
  view={{ status: current, products: null, orders: null, productsError: '', ordersError: '' }} />);
const textOf = (html: string) => html.replace(/<[^>]*>/g, '');

test('one onboarding list replaces technical-only setup with the ordered connection-to-launch sequence', () => {
  const html = guide();
  assert.equal((html.match(/<ol>/g) ?? []).length, 1, 'Do not append a second onboarding list');
  assert.equal((html.match(/<li>/g) ?? []).length, 11);
  let previous = -1;
  for (const step of ['Confirm your selected store.', 'Create this store’s Shopify app.', 'Connect and approve Shopify.',
    'Import your store data.', 'Accept the fee policy.', 'Complete payment verification.',
    'Review products, tax and shipping with Mulch.', 'Install the store-specific connector.',
    'Check the handoff without a payment.', 'Arrange separately authorized payment testing.', 'Publish only after approval.']) {
    const index = html.indexOf(`<strong>${step}</strong>`);
    assert.ok(index > previous, `Missing or out-of-order step: ${step}`);
    previous = index;
  }
  const text = textOf(html);
  for (const phrase of ['Sync now', 'Record fee-policy consent', 'actual registered country', 'Connect payments',
    'identity, business and bank details in Whop', 'Refresh verification', 'Continue verification',
    'same store account, not create another one', 'reconcile the payment, fees and Shopify order records']) {
    assert.ok(text.includes(phrase), phrase);
  }
});

test('new customers have a welcoming begin-setup link to a real local section and the existing Payments route', () => {
  const html = panel();
  assert.match(html, /Welcome — let’s set up your store/);
  assert.match(html, /<a class="button primary" href="#shopify-app-setup">Begin setup<\/a>/);
  assert.match(html, /id="shopify-app-setup"/);
  assert.match(html, /<a class="button" href="\/dashboard\/settings\/payments">Open Payments settings<\/a>/);
  assert.match(html, /<form id="shopify-connection"/);
  assert.match(html, /disabled=""[^>]*>Connect Shopify/);
  assert.match(html, /disabled=""[^>]*>Sync now/);
  assert.doesNotMatch(html, /target="_blank"|href="https?:\/\//);
});

test('legacy unconnected customers can begin at the actual connection form without invented app endpoints', () => {
  const { merchantApp: _app, ...legacy } = status;
  const html = panel(legacy);
  assert.match(html, /href="#shopify-connection">Begin setup/);
  assert.match(html, /<form id="shopify-connection"/);
  assert.doesNotMatch(html, /href="#shopify-app-setup"|id="shopify-app-setup"/);
});

test('saved read-only and paid-order apps are updated rather than replaced and reuse blank credentials', () => {
  for (const scopes of [['read_products', 'read_orders'], ['read_products', 'read_orders', 'write_orders']]) {
    const current = { ...status, connected: true, status: 'connected', scopes, orderWriteRequested: scopes.includes('write_orders'),
      merchantApp: { ...app, saved: true, clientId: 'SAVED_FIXTURE_PUBLIC_ID', scopes } };
    const html = panel(current);
    const text = textOf(html);
    assert.match(text, /Update this store’s saved Shopify app/);
    assert.match(text, /update that same app; do not create a replacement app/);
    assert.match(text, /reconnect with the saved credentials by leaving both credential fields blank/);
    assert.match(text, /saved Client Secret is never returned or refilled/);
    assert.doesNotMatch(html, /Create app → Start from Dev Dashboard|Create this store’s Shopify app|Welcome — let’s set up your store|>Begin setup</);
    assert.doesNotMatch(html, /name="mulch-shopify-app-public-id"|name="mulch-shopify-app-private-key"/);
    assert.doesNotMatch(html, /disabled=""[^>]*>Reconnect Shopify/);
  }
});

test('the app configuration remains concrete and uses server-provided URLs and required scope values', () => {
  for (const scopes of [['read_products', 'read_orders'], ['read_products', 'read_orders', 'write_orders']]) {
    const html = guide({ ...app, scopes });
    const text = textOf(html);
    assert.ok(html.includes(`<strong>${scopes.join(', ')}</strong>`));
    assert.match(text, /Dev Dashboard/);
    assert.match(text, /Embedded app OFF/);
    assert.match(text, /no optional scopes/);
    assert.match(text, /Shopify API 2026-10, then Release/);
    assert.ok(html.includes(`readOnly="" autoComplete="off" placeholder="Application URL unavailable" value="${origin}"`));
    assert.ok(html.includes(`value="${app.callbackUrl}"`));
    if (scopes.includes('write_orders')) assert.match(text, /write_orders includes read_orders/);
    else assert.doesNotMatch(html, /write_orders/);
  }
});

test('connector installation stays manual, store-specific and unpublished without native checkout fallback', () => {
  const text = textOf(guide());
  for (const phrase of ['Download this store’s connector ZIP from Payments', 'duplicate your current theme',
    'keep the duplicate unpublished', 'INSTALL.md', 'manually copy its files', 'ZIP is not a full theme',
    'cannot be uploaded as one', 'no Shop Pay or native Shopify checkout fallback', 'without submitting a payment',
    'Only after explicit authorization', 'store review and payment activation are explicitly approved',
    'do not publish a theme or automatically activate customer payments']) {
    assert.ok(text.includes(phrase), phrase);
  }
});

test('deleted technical paragraphs are absent from both new and saved onboarding surfaces', () => {
  for (const html of [panel(), panel({ ...status, connected: true, status: 'connected',
    merchantApp: { ...app, saved: true, scopes: ['read_products', 'read_orders', 'write_orders'] } })]) {
    for (const removed of ['The same onboarding works for test and production stores.',
      'Each merchant creates their own app in their store’s organization.',
      'Authorization does not enable native Shopify checkout.',
      'Continue in this tab to this store’s Shopify authorization screen.',
      'A submitted domain or OAuth return query is not proof of connection.',
      'No unattended snapshot-import worker runs.', 'Verified shopper-payment completion uses a separate durable queue']) {
      assert.ok(!html.includes(removed), `Removed copy must not return: ${removed}`);
    }
  }
});

test('snapshot revenue disclaimer is preserved exactly as fine print rather than muted copy', () => {
  const html = panel();
  const disclaimer = 'These snapshots do not contribute to Mulch-verified collected revenue, paid-order counts or fees. Shopify-reported sales appear separately on Home and Analytics. No order writes, payment activation or fulfillment verification are performed by this snapshot import.';
  assert.ok(html.includes(`<p class="fine-print">${disclaimer}</p>`));
  assert.ok(!html.includes(`<p class="muted">${disclaimer}</p>`));
});

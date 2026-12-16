import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { ShopifyPanel } from '../../src/pages/Shopify';
import type { ShopifyStatus } from '../../src/types';

const app = { enabled: true, ready: true, saved: false, applicationUrl: 'https://walkthrough-fixture.example.test', callbackUrl: 'https://walkthrough-fixture.example.test/api/shopify/callback', scopes: ['read_products', 'read_orders'] };
const root = createRoot(document.getElementById('fixture')!);
const counters = { connect: 0, sync: 0 };
function renderFixture(storeId = '11111111-1111-4111-8111-111111111111', shopDomain = 'walkthrough-fixture.myshopify.com', connected = false) {
  const status: ShopifyStatus = { configured: true, connected, status: connected ? 'connected' : 'unconnected', shopDomain,
    apiVersion: '2026-10', scopes: [...app.scopes], orderWindowDays: 60, merchantApp: app,
    sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 } };
  root.render(<ShopifyPanel shopDomain={shopDomain} storeId={storeId}
    view={{ status, products: null, orders: null, productsError: '', ordersError: '' }}
    onConnect={() => counters.connect++} onSync={() => counters.sync++} />);
}
Object.assign(window, { renderWalkthroughFixture: renderFixture, walkthroughCounters: counters });
renderFixture();

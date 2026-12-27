import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { ShopifyStatus } from '../src/types';
import type { ShopifySalesDTO } from '../src/lib/shopifySales';
import { ShopifyWalkthroughDialog } from '../src/components/ShopifySetupWalkthrough';
import { shopifyWalkthroughSteps, shopifyWizardPages } from '../src/lib/shopify-walkthrough';
import { ShopifyPanel } from '../src/pages/Shopify';
import { ShopifySalesPanel } from '../src/pages/ShopifySales';
import { HelpPage } from '../src/pages/Help';

// Actual client DOM, synthetic evidence only. No provider, browser or financial operations.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'https://history-dom.example.test/dashboard', pretendToBeVisual: true,
});
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLDialogElement', 'Event', 'MouseEvent']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key] });
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, fetch: () => assert.fail('External requests are forbidden') });
const { createRoot } = await import('react-dom/client');
const store = { id: '123e4567-e89b-42d3-a456-426614174000', shopDomain: 'history-dom.myshopify.com' };
const paid = ['read_products', 'read_orders', 'write_orders', 'read_all_orders'];
const app: NonNullable<ShopifyStatus['merchantApp']> = { enabled: true, ready: true, saved: true,
  applicationUrl: win.location.origin, callbackUrl: `${win.location.origin}/api/shopify/callback`, scopes: paid };
const status = (overrides: Partial<ShopifyStatus> = {}): ShopifyStatus => ({ configured: true, connected: true,
  status: 'connected', shopDomain: store.shopDomain, apiVersion: '2026-10', scopes: ['read_products', 'write_orders'],
  orderWindowDays: 60, orderWriteRequested: true, merchantApp: app,
  sync: { state: 'completed', products: 0, orders: 0, lastSyncedAt: '2026-12-26T00:00:00Z' }, ...overrides });
async function mounted(node: React.ReactNode) {
  const root = createRoot(win.document.getElementById('root')!);
  await act(async () => root.render(node));
  return { render: async (next: React.ReactNode) => { await act(async () => root.render(next)); },
    close: async () => { await act(async () => root.unmount()); } };
}
function wizard(current: ShopifyStatus, index = 0) {
  const currentApp = current.merchantApp ?? null;
  return <ShopifyWalkthroughDialog app={currentApp} status={current} shopDomain={store.shopDomain} storeId={store.id}
    steps={shopifyWalkthroughSteps(currentApp)} pages={shopifyWizardPages(currentApp)} index={index}
    onClose={() => {}} onStep={() => {}} onAction={() => {}} onSync={() => {}} />;
}
const panel = (current: ShopifyStatus) => <ShopifyPanel shopDomain={store.shopDomain} storeId={store.id}
  view={{ status: current, products: null, orders: null, productsError: '', ordersError: '' }} />;
const text = () => win.document.getElementById('root')!.textContent!;


test('new and saved app wizard copies four requested scopes and asks for exact paid-writeback fields in initial setup', async () => {
  const copied: string[] = [];
  Object.defineProperty(win.navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  const root = await mounted(wizard(status()));
  try {
    for (const saved of [true, false]) {
      await root.render(wizard(status({ merchantApp: { ...app, saved } })));
      const config = win.document.querySelector('[data-wizard-section="app-configuration"]')!;
      assert.ok(config);
      assert.match(config.textContent!, /Dev Dashboard → Apps → same app → Settings → Access requests → Protected customer data access → Manage/);
      assert.match(config.textContent!, /select Customer data, Name, Address and Email\. Do not select Phone/);
      assert.match(config.textContent!, /Select Request access once.*during app setup/);
      assert.doesNotMatch(config.textContent!, /Level 2 fields are not needed|Leave the Level 2 fields/);
      const scopes = Array.from(config.querySelectorAll('input')).find(input => input.value === paid.join(', '));
      assert.ok(scopes, 'The exact four server-provided scopes are displayed');
      const copy = Array.from(config.querySelectorAll('button')).find(button => /Copy Required access scopes|Copied/.test(button.textContent!));
      assert.ok(copy); await act(async () => copy.click());
      assert.equal(copied.at(-1), paid.join(', '));
      assert.match(text(), /Selected is not approval/);
      assert.doesNotMatch(config.textContent!, /access is granted|Customer data granted|writeback is ready/);
    }
  } finally { await root.close(); }
});

test('old paid native grants remain connected and sync-enabled with a voluntary history extension notice', async () => {
  const root = await mounted(panel(status()));
  try {
    for (const scopes of [['read_products', 'write_orders'], ['read_products', 'read_orders', 'write_orders']]) {
      const current = status({ scopes });
      await root.render(panel(current));
      assert.match(text(), /Optional historical access is not granted.*existing working connection remains valid.*To extend access, release this same app with read_all_orders/);
      assert.match(text(), /Last 60 days/);
      assert.doesNotMatch(text(), /This app does not match|All available order dates|read_all_orders granted/);
      assert.equal(win.document.querySelector<HTMLButtonElement>('button[data-shopify-sync]')?.disabled, false);
      await root.render(wizard(current, 1));
      assert.equal(win.document.querySelector<HTMLButtonElement>('button[data-shopify-sync]')?.disabled, false);
      assert.match(text(), /Last 60 days/);
    }
  } finally { await root.close(); }
});

test('actual historical grants show all available dates and bounded partial coverage, never an imported-complete-history claim', async () => {
  const history = status({ scopes: ['read_products', 'write_orders', 'read_all_orders'], orderWindowDays: null,
    sync: { ...status().sync, state: 'partial', truncated: true } });
  const root = await mounted(panel(history));
  try {
    assert.match(text(), /All available order dates.*read_all_orders granted.*1,000.*not a complete-history guarantee/);
    assert.doesNotMatch(text(), /Last 60 days|Optional historical access is not granted|null days|complete history imported/);
    await root.render(wizard(history, 1));
    assert.match(text(), /All available order dates/);
    assert.match(text(), /Coverage is partial/);
    const sales: ShopifySalesDTO = { ...history, storeId: store.id, source: 'shopify-read-only',
      coverage: { windowDays: null, maxOrders: 1000, fullHistory: false, partial: true }, items: [],
      summary: { importedOrders: 0, liveOrders: 0, testOrders: 0, unclassifiedOrders: 0, cancelledOrders: 0, currencies: [] } };
    await root.render(<ShopifySalesPanel store={store} sales={sales} />);
    assert.match(text(), /All available order dates.*1,000/);
    assert.match(text(), /Partial coverage.*granted date range/);
    assert.doesNotMatch(text(), /rolling 60-day|within the 60-day window|complete history imported/);
    await root.render(panel(status({ connected: false, status: 'authorization_pending', scopes: paid, orderWindowDays: null })));
    assert.match(text(), /Requested permissions/);
    assert.doesNotMatch(text(), /read_all_orders granted|All available order dates/);
  } finally { await root.close(); }
});

test('readonly app copies no write scope; Help documents exact paid fields, optional history and approval limits', async () => {
  const reads = ['read_products', 'read_orders', 'read_all_orders'];
  const root = await mounted(wizard(status({ merchantApp: { ...app, scopes: reads }, scopes: reads, orderWriteRequested: false, orderWindowDays: null })));
  try {
    const config = win.document.querySelector('[data-wizard-section="app-configuration"]')!;
    assert.ok(Array.from(config.querySelectorAll('input')).some(input => input.value === reads.join(', ')));
    assert.doesNotMatch(config.textContent!, /write_orders/);
    assert.match(config.textContent!, /no customer names, addresses, emails or phone fields are imported/);
    await root.render(<HelpPage />);
    assert.match(text(), /read_products, read_orders, write_orders, read_all_orders/);
    assert.match(text(), /Customer data, Name, Address and Email; do not select Phone/);
    assert.match(text(), /Selected is not approval/);
    assert.match(text(), /Merchant-organization apps do not need separate Shopify approval for read_all_orders; public and other app types may/);
    assert.match(text(), /Granted historical access does not mean complete history has been imported/);
    assert.doesNotMatch(text(), /Level 2 fields are not needed/);
  } finally { await root.close(); }
});
after(() => dom.window.close());

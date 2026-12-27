import test from 'node:test';
import assert from 'node:assert/strict';
import type { ShopifyStatus } from '../src/types';
import { canSyncShopify, safeShopifyOAuthUrl, startShopifyAuthorization } from '../src/lib/shopify';
import { hasShopifyHistoricalAccess, matchesShopifyScopes, parseShopifyScopes, shopifyOrderAccessDescription } from '../src/lib/shopify-access';
import { shopifyWalkthroughSteps, walkthroughVerified } from '../src/lib/shopify-walkthrough';
import { validateShopifySales, validateShopifySalesStatus } from '../src/lib/shopifySales';
import type { Requester } from '../src/lib/api';

const store = { id: 'history-fixture', shopDomain: 'history-fixture.myshopify.com' };
const origin = 'https://history-fixture.example.test';
const readonly = ['read_products', 'read_orders', 'read_all_orders'];
const paid = ['read_products', 'read_orders', 'write_orders', 'read_all_orders'];
const app: NonNullable<ShopifyStatus['merchantApp']> = { enabled: true, ready: true, saved: true,
  applicationUrl: origin, callbackUrl: `${origin}/api/shopify/callback`, scopes: paid };
const status = (overrides: Partial<ShopifyStatus> = {}): ShopifyStatus => ({ configured: true, connected: true,
  status: 'connected', shopDomain: store.shopDomain, apiVersion: '2026-10', scopes: ['read_products', 'write_orders'],
  orderWindowDays: 60, orderWriteRequested: true, merchantApp: app,
  sync: { state: 'completed', products: 0, orders: 0, lastSyncedAt: '2026-12-26T00:00:00Z' }, ...overrides });
const oauth = (scopes: string[]) => `https://${store.shopDomain}/admin/oauth/authorize?${new URLSearchParams({
  client_id: 'synthetic-public-client', state: 'synthetic-state', redirect_uri: app.callbackUrl, scope: scopes.join(','),
})}`;
const sales = (current: ShopifyStatus) => ({ ...current, storeId: store.id, source: 'shopify-read-only',
  coverage: { windowDays: current.orderWindowDays, maxOrders: 1000, fullHistory: false, partial: false }, items: [],
  summary: { importedOrders: 0, liveOrders: 0, testOrders: 0, unclassifiedOrders: 0, cancelledOrders: 0, currencies: [] } });

test('new OAuth accepts four requested scopes only with unchanged explicit write opt-in; readonly accepts three', async () => {
  assert.equal(safeShopifyOAuthUrl(oauth(paid), store.shopDomain, origin, true), oauth(paid));
  for (const indicator of [undefined, false, 'true', 1, {}]) assert.equal(safeShopifyOAuthUrl(oauth(paid), store.shopDomain, origin, indicator), null);
  assert.equal(safeShopifyOAuthUrl(oauth(readonly), store.shopDomain, origin), oauth(readonly));
  assert.equal(safeShopifyOAuthUrl(oauth(['read_products', 'read_orders', 'write_orders']), store.shopDomain, origin, true), oauth(['read_products', 'read_orders', 'write_orders']));
  const calls: unknown[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown): Promise<T> => {
    calls.push({ path, options }); return { state: 'authorization_pending', url: oauth(paid), orderWriteRequested: true } as T;
  };
  assert.equal(await startShopifyAuthorization(api, store, 'synthetic-csrf', origin), oauth(paid));
  assert.deepEqual(calls, [{ path: '/api/stores/history-fixture/connections/shopify', options: {
    method: 'POST', csrf: 'synthetic-csrf', body: { shopDomain: store.shopDomain },
  } }]);
});

test('native paid grants with implied reads and optional history match new requests without blocking old connections', () => {
  for (const granted of [['read_products', 'write_orders'], ['read_products', 'read_orders', 'write_orders'],
    ['read_products', 'write_orders', 'read_all_orders'], [...paid].reverse()]) {
    const current = status({ scopes: granted });
    assert.equal(matchesShopifyScopes(paid, granted), true);
    assert.equal(canSyncShopify(current), true);
    assert.equal(walkthroughVerified(shopifyWalkthroughSteps(app).find(step => step.id === 'connect-shopify')!, current), true);
  }
  for (const requested of [readonly, ['read_products', 'read_orders']]) {
    assert.equal(matchesShopifyScopes(requested, ['read_orders', 'read_products']), true);
    assert.equal(matchesShopifyScopes(requested, readonly), true);
    assert.equal(matchesShopifyScopes(requested, paid), false);
  }
});

test('requested paid-app metadata cannot enable write mode without the explicit server opt-in', () => {
  for (const orderWriteRequested of [undefined, false]) {
    for (const scopes of [paid, ['read_products', 'write_orders'], ['read_products', 'write_orders', 'read_all_orders']]) {
      assert.equal(canSyncShopify(status({ orderWriteRequested, scopes })), false);
    }
    for (const scopes of [['read_products', 'read_orders'], readonly]) {
      assert.equal(canSyncShopify(status({ orderWriteRequested, scopes })), true,
        'A saved requested paid profile does not invalidate an actual read-only grant');
    }
  }
});

test('history does not replace base scopes or permit duplicate, malformed or unrelated grants', () => {
  const bad: unknown[] = [[], ['read_all_orders'], ['read_products', 'read_all_orders'],
    ['read_orders', 'read_all_orders'], [...paid, 'read_all_orders'], [...paid, 'write_products'],
    [...paid, 'read_customers'], ['read_products', ' write_orders'], ['read_products', null], 'read_products,write_orders'];
  for (const scopes of bad) {
    assert.equal(parseShopifyScopes(scopes), null, JSON.stringify(scopes));
    assert.equal(matchesShopifyScopes(paid, scopes), false);
    assert.equal(matchesShopifyScopes(scopes, paid), false);
    assert.equal(canSyncShopify(status({ scopes: scopes as string[] })), false);
  }
  for (const scopes of [['read_products', 'read_all_orders'], [...readonly, 'read_all_orders'], [...paid, 'read_customers']]) {
    assert.equal(safeShopifyOAuthUrl(oauth(scopes), store.shopDomain, origin, true), null);
  }
});

test('historical window is based only on actual connected read_all_orders, never requested configuration', () => {
  const old = status();
  assert.equal(hasShopifyHistoricalAccess(old), false);
  assert.match(shopifyOrderAccessDescription(old), /Last 60 days/);
  const history = status({ scopes: ['read_products', 'write_orders', 'read_all_orders'], orderWindowDays: null });
  assert.equal(hasShopifyHistoricalAccess(history), true);
  assert.match(shopifyOrderAccessDescription(history), /All available order dates.*read_all_orders granted.*1,000.*not a complete-history guarantee/);
  assert.throws(() => validateShopifySalesStatus(status({ orderWindowDays: null }), store), /malformed/);
  assert.throws(() => validateShopifySalesStatus({ ...history, orderHistory: 'last-60-days' }, store), /malformed/);
  for (const current of [status({ connected: false, status: 'authorization_pending', scopes: paid, orderWindowDays: null }),
    { ...history, configured: false }, { ...history, status: 'revoked' }]) {
    assert.doesNotMatch(shopifyOrderAccessDescription(current), /All available order dates|read_all_orders granted/);
    assert.match(shopifyOrderAccessDescription(current), /Historical order access is not currently confirmed/);
    assert.equal(validateShopifySalesStatus(current, store), current, 'Saved native scopes retain snapshot dates, not current authorization');
  }
  assert.equal(validateShopifySalesStatus(history, store), history);
  const eligible = validateShopifySales(sales(history), store);
  assert.equal(eligible.coverage.windowDays, null);
  assert.equal(eligible.coverage.fullHistory, false, 'No completeness is inferred from historical permission');
  assert.equal(validateShopifySales({ ...sales(history), coverage: { windowDays: null, maxOrders: 1000, fullHistory: true, partial: false } }, store).coverage.fullHistory, true,
    'The backend fullHistory flag describes eligible dates, not imported completeness');
  assert.equal(validateShopifySales(sales(old), store).coverage.windowDays, 60);
  assert.throws(() => validateShopifySales({ ...sales(old), coverage: { windowDays: null, maxOrders: 1000, fullHistory: true, partial: false } }, store), /malformed/);
  assert.throws(() => validateShopifySales({ ...sales(history), coverage: { windowDays: 60, maxOrders: 1000, fullHistory: false, partial: false } }, store), /malformed/);
});

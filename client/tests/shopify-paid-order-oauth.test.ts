import test from 'node:test';
import assert from 'node:assert/strict';
import type { Requester } from '../src/lib/api';
import { safeShopifyOAuthUrl, startShopifyAuthorization } from '../src/lib/shopify';

const shop = 'synthetic-shop.myshopify.com', origin = 'https://merchant.example.test';
const url = (scope?: string) => {
  const value = new URL(`https://${shop}/admin/oauth/authorize`);
  value.search = new URLSearchParams({ client_id: 'synthetic-client', state: 'synthetic-state', redirect_uri: `${origin}/api/shopify/callback`, ...(scope === undefined ? {} : { scope }) }).toString();
  return value.href;
};
const reads = 'read_products,read_orders', writes = `${reads},write_orders`;

test('exact three-scope OAuth URL requires explicit boolean from trusted begin response', () => {
  assert.equal(safeShopifyOAuthUrl(url(reads), shop, origin), url(reads));
  assert.equal(safeShopifyOAuthUrl(url(writes), shop, origin), null);
  for (const indicator of [false, undefined, 'true', 1, {}, { orderWriteRequested: true }]) assert.equal(safeShopifyOAuthUrl(url(writes), shop, origin, indicator), null);
  assert.equal(safeShopifyOAuthUrl(url(writes), shop, origin, true), url(writes));
  assert.equal(safeShopifyOAuthUrl(url('write_orders,read_orders,read_products'), shop, origin, true), url('write_orders,read_orders,read_products'));
  for (const scope of [undefined, '', 'write_orders', reads, `${writes},write_products`, `${writes},write_orders`, 'read_products,write_orders']) {
    assert.equal(safeShopifyOAuthUrl(url(scope), shop, origin, true), null);
  }
  for (const scope of [undefined, '', 'read_products', 'read_orders', `${reads},read_orders`]) assert.equal(safeShopifyOAuthUrl(url(scope), shop, origin), null);
  assert.equal(safeShopifyOAuthUrl(`${url(writes)}&orderWriteRequested=true`, shop, origin), null);
});

test('authorization consumes opt-in solely from begin response and never sends write-scope browser input', async () => {
  const store = { id: 'synthetic-store', shopDomain: shop };
  for (const indicator of [undefined, false, 'true', true]) {
    const calls: unknown[] = [];
    const api: Requester = async <T>(path: string, options?: unknown): Promise<T> => {
      calls.push({ path, options });
      return { state: 'authorization_pending', url: url(writes), orderWriteRequested: indicator } as T;
    };
    if (indicator === true) assert.equal(await startShopifyAuthorization(api, store, 'synthetic-csrf', origin), url(writes));
    else await assert.rejects(startShopifyAuthorization(api, store, 'synthetic-csrf', origin), /No redirect was opened/);
    assert.deepEqual(calls, [{ path: '/api/stores/synthetic-store/connections/shopify', options: { method: 'POST', csrf: 'synthetic-csrf', body: { shopDomain: shop } } }]);
  }
});

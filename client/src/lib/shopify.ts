import type { ShopifyOrder, ShopifyProduct, ShopifySnapshots, ShopifyStatus, Store } from '../types';
import type { Requester } from './api';
import { describeError, storePath } from './api';
import { sandboxBilling } from './billing-links';
import { sandboxShopifyOrderWrites, SANDBOX_SHOPIFY_CLIENT_ID } from './sandbox-environment';

export const SHOPIFY_DISPLAY_LIMIT = 50;
type ShopifyStore = Pick<Store, 'id' | 'shopDomain'>;

// This is deliberately stricter than the generic payment-provider URL helper.
// Supply the browser's current origin, or an explicit trusted origin in SSR tests.
export function safeShopifyOAuthUrl(value: unknown, shopDomain: string, expectedOrigin: string, sandboxEnabled = sandboxBilling): string | null {
  if (typeof value !== 'string' || /[\s\\\u0000-\u001f\u007f]/.test(value) ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.myshopify\.com$/.test(shopDomain)) return null;
  try {
    const url = new URL(value);
    // Check the raw authority too: URL parsing otherwise removes an explicit :443 port.
    const authority = /^https:\/\/([^/?#]+)/.exec(value)?.[1];
    if (authority !== shopDomain || url.protocol !== 'https:' || url.hostname !== shopDomain ||
        url.port || url.username || url.password || url.hash || url.pathname !== '/admin/oauth/authorize') return null;
    for (const key of url.searchParams.keys()) if (url.searchParams.getAll(key).length !== 1) return null;
    for (const key of ['client_id', 'state', 'redirect_uri']) {
      const field = url.searchParams.get(key);
      if (!field || field !== field.trim() || /[\u0000-\u001f\u007f]/.test(field)) return null;
    }
    const callbackValue = url.searchParams.get('redirect_uri')!;
    if (/[\s\\]/.test(callbackValue)) return null;
    const callback = new URL(callbackValue), expected = new URL(expectedOrigin);
    if (expected.protocol !== 'https:' || expected.origin !== expectedOrigin || expected.username || expected.password ||
        callback.protocol !== 'https:' || callback.origin !== expected.origin || callback.username || callback.password ||
        callback.pathname !== '/api/shopify/callback' || callback.search || callback.hash) return null;
    // Production stays read-only. The guarded test build may request exactly
    // both reads plus write_orders and optionally write_draft_orders, for this app only.
    const scope = url.searchParams.get('scope');
    if (scope !== null) {
      const scopes = scope.split(',');
      const allowed = sandboxShopifyOrderWrites(shopDomain, expectedOrigin, sandboxEnabled)
        ? ['read_products', 'read_orders', 'write_orders', 'write_draft_orders'] : ['read_products', 'read_orders'];
      if (!scope || scopes.some(item => !allowed.includes(item))) return null;
      if ((scopes.includes('write_orders') || scopes.includes('write_draft_orders')) && (![3, 4].includes(scopes.length) || new Set(scopes).size !== scopes.length
          || !scopes.includes('read_products') || !scopes.includes('read_orders')
          || !scopes.includes('write_orders') || (scopes.length === 4 && !scopes.includes('write_draft_orders'))
          || url.searchParams.get('client_id') !== SANDBOX_SHOPIFY_CLIENT_ID)) return null;
    }
    return value; // Continue to the exact trusted server URL; never construct a checkout fallback.
  } catch { return null; }
}

export function canSyncShopify(status: ShopifyStatus | null, busy = false): boolean {
  return !!status && status.configured && status.connected && status.status === 'connected' && !busy &&
    !['running', 'syncing', 'in_progress', 'pending', 'queued'].includes(status.sync.state);
}

export async function startShopifyAuthorization(api: Requester, store: ShopifyStore, csrf: string, expectedOrigin: string, sandboxEnabled = sandboxBilling): Promise<string> {
  const response = await api<{ url?: unknown; state?: string }>(storePath(store.id, 'connections/shopify'), {
    method: 'POST', csrf, body: { shopDomain: store.shopDomain },
  });
  const safe = safeShopifyOAuthUrl(response.url, store.shopDomain, expectedOrigin, sandboxEnabled);
  if (response.state !== 'authorization_pending' || !safe) {
    throw new Error('The server did not return a valid Shopify authorization URL for this store. No redirect was opened.');
  }
  return safe;
}

export interface ShopifyView {
  status: ShopifyStatus;
  products: ShopifySnapshots<ShopifyProduct> | null;
  orders: ShopifySnapshots<ShopifyOrder> | null;
  productsError: string;
  ordersError: string;
}

export async function loadShopifyView(api: Requester, store: ShopifyStore, knownStatus?: ShopifyStatus, isCurrent: () => boolean = () => true): Promise<ShopifyView> {
  const status = knownStatus ?? await api<ShopifyStatus>(storePath(store.id, 'shopify/status'));
  if (status.shopDomain !== store.shopDomain) throw new Error('Shopify status did not match the selected store. No snapshots were loaded.');
  const view: ShopifyView = { status, products: null, orders: null, productsError: '', ordersError: '' };
  if (!isCurrent() || !status.configured || !status.connected || status.status !== 'connected') return view;
  // One bounded read of each endpoint. No provider requests, pagination loop, polling or automatic sync.
  const [products, orders] = await Promise.allSettled([
    api<ShopifySnapshots<ShopifyProduct>>(storePath(store.id, 'shopify/products')),
    api<ShopifySnapshots<ShopifyOrder>>(storePath(store.id, 'shopify/orders')),
  ]);
  if (products.status === 'fulfilled') view.products = products.value;
  else view.productsError = describeError(products.reason);
  if (orders.status === 'fulfilled') view.orders = orders.value;
  else view.ordersError = describeError(orders.reason);
  return view;
}

export async function syncShopifyView(api: Requester, store: ShopifyStore, csrf: string, current: ShopifyStatus | null, isCurrent: () => boolean = () => true): Promise<ShopifyView> {
  if (!canSyncShopify(current)) throw new Error('A current connected, idle Shopify authorization is required before syncing.');
  const status = await api<ShopifyStatus>(storePath(store.id, 'shopify/sync'), { method: 'POST', csrf, body: {} });
  return loadShopifyView(api, store, status, isCurrent);
}

// Shopify uses decimal strings with an explicit currency, not our USD fee-ledger minor units.
export function shopifyAmount(amount: string | null, currencyCode: string): string {
  return amount !== null && /^-?\d+(?:\.\d+)?$/.test(amount) && /^[A-Z]{3}$/.test(currencyCode)
    ? `${currencyCode} ${amount}` : 'Not reported';
}

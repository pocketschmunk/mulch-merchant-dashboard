import type { ShopifyOrder, ShopifyProduct, ShopifySnapshots, ShopifyStatus, Store } from '../types';
import type { Requester } from './api';
import { describeError, storePath } from './api';
import { parseShopifyScopes, validShopifyGrantedScopes } from './shopify-access';

export const SHOPIFY_DISPLAY_LIMIT = 50;
type ShopifyStore = Pick<Store, 'id' | 'shopDomain'>;

export interface ShopifyAppCredentials { clientId: string; clientSecret: string }
export const SHOPIFY_DUPLICATE_CREDENTIALS_MESSAGE = "The Client Secret must be different from the Client ID. Copy the Client Secret from this Shopify app's Settings > Credentials.";

// Saved public IDs are display-only: reuse is requested by omitting BOTH fields.
export function shopifyCredentialPair(fields: ShopifyAppCredentials, saved = false): ShopifyAppCredentials | undefined {
  const clientId = fields.clientId.trim(), clientSecret = fields.clientSecret;
  if (!clientId && !clientSecret.trim() && saved) return undefined;
  if (!clientId || !clientSecret.trim()) throw new Error('Enter both the Client ID and Client Secret, or leave both blank to reuse a saved app. A first connection requires both.');
  if (clientSecret === clientId) throw new Error(SHOPIFY_DUPLICATE_CREDENTIALS_MESSAGE);
  return { clientId, clientSecret };
}

export function shopifyAuthorizationCredentials(status: ShopifyStatus | null, shopDomain: string, fields: ShopifyAppCredentials): ShopifyAppCredentials | undefined {
  if (!status || status.shopDomain !== shopDomain) throw new Error('Refresh Shopify status for the selected store before connecting.');
  if (status.merchantApp?.enabled === true && !status.merchantApp.ready) {
    throw new Error('Merchant-created Shopify apps are unavailable until the server confirms credential infrastructure and database migration readiness.');
  }
  if (!status.configured || status.status === 'redacted') throw new Error('Shopify authorization is unavailable for this store.');
  // An absent/disabled extension keeps the existing TEST connector body unchanged.
  // Pending status permits only a request to reuse the draft. The server still
  // requires exact owner/store/domain, live initiating session and intact expiry.
  return status.merchantApp?.enabled === true ? shopifyCredentialPair(fields, status.merchantApp.saved || status.status === 'authorization_pending') : undefined;
}

export function canConnectShopify(status: ShopifyStatus | null, shopDomain: string, fields: ShopifyAppCredentials, busy = false): boolean {
  if (busy) return false;
  try { shopifyAuthorizationCredentials(status, shopDomain, fields); return true; } catch { return false; }
}

export interface ShopifyOperationScope { version: number; active: boolean; pending: boolean }
export function isCurrentShopifyOperation(current: ShopifyOperationScope, captured: ShopifyOperationScope, version: number): boolean {
  return current === captured && captured.active && captured.version === version;
}

// This is deliberately stricter than the generic payment-provider URL helper.
// Supply the browser's current origin, or an explicit trusted origin in SSR tests.
// The fourth argument is ONLY the trusted server begin response's indicator.
export function safeShopifyOAuthUrl(value: unknown, shopDomain: string, expectedOrigin: string, orderWriteRequested: unknown = false): string | null {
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
    // Strict base set plus optional history, no duplicates/arbitrary scopes. A URL/query flag
    // cannot opt in; only an explicit boolean from the server begin response can.
    const scope = url.searchParams.get('scope');
    const suppliedScopes = parseShopifyScopes(scope?.split(','));
    // Requests include explicit read_orders; native grants are matched separately with write implication.
    if (!suppliedScopes || !suppliedScopes.includes('read_orders') ||
      suppliedScopes.includes('write_orders') !== (orderWriteRequested === true)) return null;
    return value; // Continue to the exact trusted server URL; never construct a checkout fallback.
  } catch { return null; }
}

export function canSyncShopify(status: ShopifyStatus | null, busy = false): boolean {
  return !!status && status.configured && status.connected && status.status === 'connected' && !busy &&
    validShopifyGrantedScopes(status) &&
    !(status.merchantApp?.enabled === true && !status.merchantApp.ready) &&
    !['running', 'syncing', 'in_progress', 'pending', 'queued'].includes(status.sync.state);
}

export async function startShopifyAuthorization(api: Requester, store: ShopifyStore, csrf: string, expectedOrigin: string, credentials?: ShopifyAppCredentials): Promise<string> {
  const { id, shopDomain } = store;
  const pair = credentials ? shopifyCredentialPair(credentials, true) : undefined;
  const response = await api<{ url?: unknown; state?: string; orderWriteRequested?: unknown }>(storePath(id, 'connections/shopify'), {
    method: 'POST', csrf, body: { shopDomain, ...pair },
  });
  const safe = safeShopifyOAuthUrl(response.url, shopDomain, expectedOrigin, response.orderWriteRequested);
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

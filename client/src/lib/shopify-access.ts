import type { ShopifyStatus } from '../types';

const ALLOWED_SCOPES = new Set(['read_products', 'read_orders', 'write_orders', 'read_all_orders']);

/** Native grants can omit read_orders when write_orders implies it. History never replaces base access. */
export function parseShopifyScopes(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every(scope => typeof scope === 'string' && ALLOWED_SCOPES.has(scope)) ||
      new Set(value).size !== value.length || !value.includes('read_products') ||
      !value.includes('read_orders') && !value.includes('write_orders')) return null;
  return value;
}

/** Historical access is optional for existing working connections; paid-order permission is not. */
export function matchesShopifyScopes(required: unknown, granted: unknown): boolean {
  const requested = parseShopifyScopes(required), actual = parseShopifyScopes(granted);
  return !!requested && !!actual && requested.includes('write_orders') === actual.includes('write_orders');
}

export function validShopifyGrantedScopes(status: ShopifyStatus): boolean {
  // Requested metadata is not authority to switch the adapter to write mode.
  // Preserve old read-only grants even if a saved app advertises paid scopes.
  if (status.merchantApp && !parseShopifyScopes(status.merchantApp.scopes)) return false;
  const required = status.orderWriteRequested === true
    ? ['read_products', 'read_orders', 'write_orders'] : ['read_products', 'read_orders'];
  return matchesShopifyScopes(required, status.scopes);
}

/** Requested app configuration is not grant evidence. Only a current connected grant can open older orders. */
export function hasShopifyHistoricalAccess(status: ShopifyStatus | null): boolean {
  return !!status && status.configured === true && status.connected === true && status.status === 'connected' &&
    validShopifyGrantedScopes(status) && status.scopes.includes('read_all_orders');
}

export function shopifyOrderAccessDescription(status: ShopifyStatus | null): string {
  if (!status) return 'Order access not yet confirmed; imports are bounded to at most 1,000 orders.';
  if (status.orderWindowDays === null && hasShopifyHistoricalAccess(status)) {
    return 'All available order dates · read_all_orders granted · up to 1,000 imported orders; not a complete-history guarantee.';
  }
  if (status.orderWindowDays === null) {
    return 'Historical order access is not currently confirmed. Saved snapshots may cover older dates; imports are bounded to 1,000 orders and do not guarantee complete history.';
  }
  return 'Last 60 days · rolling 60-day order-creation window · up to 1,000 imported orders. Older orders are not included; this is not a lifetime sales report.';
}

export const SHOPIFY_PROTECTED_DATA_PATH = 'Dev Dashboard → Apps → same app → Settings → Access requests → Protected customer data access → Manage';
export const SHOPIFY_PROTECTED_DATA_APPROVAL = 'Select Request access. Selected is not approval. Complete any required data-protection details truthfully and wait until access is granted. API scopes, a released version and walkthrough progress do not confirm protected customer data approval.';
export function shopifyProtectedDataSelection(paidOrders: boolean): string {
  return paidOrders
    ? 'For full paid-order writeback, select Customer data, Name, Address and Email. Do not select Phone. Request these needed fields once during app setup.'
    : 'For read-only snapshots, select Customer data; no customer names, addresses, emails or phone fields are imported. Full paid-order writeback separately needs approved Customer data, Name, Address and Email, not Phone.';
}
export const SHOPIFY_HISTORY_SETUP = 'New app setup requests read_all_orders alongside the base order scopes. Merchant-organization apps do not need separate Shopify approval for read_all_orders; public and other app types may. A requested scope is not a grant. Existing working connections without read_all_orders remain valid with a 60-day window; update the same app and reconnect only to extend access. Imports remain bounded to 1,000 orders and may be partial, even with older-order access.';

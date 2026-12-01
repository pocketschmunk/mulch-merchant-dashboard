import { sandboxBilling } from './billing-links';

// Public identity only. Never grant permissions or relax server authorization.
export const SANDBOX_SHOPIFY_CLIENT_ID = '5698be458c8eb8f8e30fe2b4cb493fdb';
export const SANDBOX_SHOPIFY_ORIGIN = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
export const SANDBOX_SHOPIFY_SHOP = 'mulch-integration-test.myshopify.com';

export function sandboxShopifyOrderWrites(shopDomain: string, expectedOrigin: string, enabled = sandboxBilling): boolean {
  return enabled === true && shopDomain === SANDBOX_SHOPIFY_SHOP && expectedOrigin === SANDBOX_SHOPIFY_ORIGIN;
}

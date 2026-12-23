import { ApiError, storePath } from './api';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
export const CONNECTOR_RENDER_CODE = "{% render 'mulch-shopper-checkout', cart_form_id: 'cart' %}";

export function checkoutLoaderScriptTag(appOrigin: string, storeId: string, shopDomain: string): string {
  const normalizedStore = typeof storeId === 'string' ? storeId.trim().toLowerCase() : '';
  if (!LOWER_UUID.test(normalizedStore)) return '';
  if (typeof shopDomain !== 'string' || shopDomain.length > 128 || !SHOP_DOMAIN.test(shopDomain)) return '';
  if (typeof appOrigin !== 'string' || appOrigin.length > 2048 || /[\s\u0000-\u001f\u007f\\<>"'`{}]/.test(appOrigin)) return '';
  let parsed: URL;
  try { parsed = new URL(appOrigin); } catch { return ''; }
  if (parsed.protocol !== 'https:' || parsed.origin !== appOrigin || parsed.username ||
      parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') return '';
  return `<script src="${parsed.origin}/checkout-loader.js?store=${normalizedStore}&shop=${shopDomain}" defer></script>`;
}

export async function fetchStorefrontConnector(storeId: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<{ blob: Blob; filename: string }> {
  if (!UUID.test(storeId)) throw new ApiError(400, 'invalid_store', 'Select a valid Mulch store before downloading its connector.');
  let response: Response;
  try {
    response = await fetcher(storePath(storeId, 'storefront-connector'), { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { Accept: 'application/zip' }, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, 'server_unavailable', 'The connector could not be downloaded. Check your connection and try again.');
  }
  if (!response.ok) {
    const message = response.status === 401 ? 'Sign in again before downloading your connector.'
      : response.status === 402 ? 'Refresh your paid membership verification before downloading your connector.'
      : response.status === 404 ? 'This store is unavailable. Select your current paid store and try again.'
      : 'The connector is unavailable. No theme or payment settings were changed.';
    throw new ApiError(response.status, 'connector_unavailable', message);
  }
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/zip') {
    throw new ApiError(502, 'invalid_connector', 'The server did not return a connector ZIP. No file was installed.');
  }
  const blob = await response.blob();
  if (blob.size < 22 || blob.size > 262144) throw new ApiError(502, 'invalid_connector', 'The connector download is incomplete or too large. No file was installed.');
  return { blob, filename: `mulch-storefront-connector-${storeId.toLowerCase()}.zip` };
}

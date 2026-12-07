import { ApiError, storePath } from './api';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const CONNECTOR_RENDER_CODE = "{% render 'mulch-shopper-checkout', cart_form_id: 'cart' %}";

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

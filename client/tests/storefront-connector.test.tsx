import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { CONNECTOR_RENDER_CODE, fetchStorefrontConnector } from '../src/lib/storefront-connector';
import { StorefrontConnectorInstall } from '../src/pages/StorefrontConnector';

const storeId = '123e4567-e89b-42d3-a456-426614174000';
const zip = () => new Response(new Uint8Array(40), { headers: { 'Content-Type': 'application/zip' } });
test('download uses the selected store, same-origin session and no payment or secret payload', async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetcher: typeof fetch = async (path, init) => { calls.push({ path: String(path), init: init! }); return zip(); };
  const signal = new AbortController().signal;
  const result = await fetchStorefrontConnector(storeId, signal, fetcher);
  assert.equal(result.filename, `mulch-storefront-connector-${storeId}.zip`); assert.equal(result.blob.type, 'application/zip');
  assert.equal(calls.length, 1); assert.equal(calls[0].path, `/api/stores/${storeId}/storefront-connector`);
  assert.deepEqual(calls[0].init, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/zip' }, signal });
});
test('invalid stores fail before any request and response headers cannot choose a filename', async () => {
  let calls = 0; const fetcher: typeof fetch = async () => { calls++; return new Response(new Uint8Array(40), { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="../../another-store.zip"' } }); };
  for (const id of ['', '../other', 'https://foreign.example.test', 'not-a-store']) await assert.rejects(fetchStorefrontConnector(id, undefined, fetcher));
  assert.equal(calls, 0); assert.equal((await fetchStorefrontConnector(storeId, undefined, fetcher)).filename, `mulch-storefront-connector-${storeId}.zip`);
});
test('authentication, payment access, missing store, unexpected MIME, short and oversized responses cannot be downloaded', async () => {
  for (const status of [401, 402, 404, 503]) await assert.rejects(fetchStorefrontConnector(storeId, undefined, async () => new Response('PRIVATE_PROVIDER_DATA', { status })), error => error instanceof Error && !error.message.includes('PRIVATE_PROVIDER_DATA'));
  for (const response of [new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }), new Response('', { headers: { 'Content-Type': 'application/zip' } }), new Response(new Uint8Array(262145), { headers: { 'Content-Type': 'application/zip' } })]) {
    await assert.rejects(fetchStorefrontConnector(storeId, undefined, async () => response));
  }
  await assert.rejects(fetchStorefrontConnector(storeId, undefined, async () => { throw new Error('PRIVATE_PROVIDER_DATA'); }), /Check your connection/);
});
test('installation screen distinguishes downloading from installation, publication and payment activation', () => {
  const html = renderToStaticMarkup(<StorefrontConnectorInstall storeId={storeId} />);
  assert.match(html, /Download this store’s connector/); assert.match(html, /keep the duplicate unpublished/);
  assert.match(html, /not a complete theme/); assert.match(html, /cart drawer and cart notification/);
  assert.match(html, /actual form ID/); assert.match(html, /no Shop Pay or native checkout fallback/);
  assert.match(html, /does not publish a theme/); assert.match(html, /enable live payments/);
  assert.doesNotMatch(html, /<iframe|<input[^>]*password|\/checkout\?/);
  assert.equal(CONNECTOR_RENDER_CODE, "{% render 'mulch-shopper-checkout', cart_form_id: 'cart' %}");
});

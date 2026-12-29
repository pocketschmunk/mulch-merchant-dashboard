import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CustomerPortalDelivery, CustomerPortalPaymentMethodControls } from '../src/pages/CustomerPortal';
import { createCustomerPortalClient, customerPortalPolicy, CustomerPortalError, readPortalPaymentMethodStatus, safePortalPaymentMethodAuthorizeUrl, safePortalAuthorizeUrl } from '../src/lib/customer-portal';
import type { PortalTransport, PortalPaymentMethodStatus } from '../src/lib/customer-portal';

const storeId = randomUUID(), subscriptionId = randomUUID(), deliveryId = randomUUID(), origin = 'https://portal.example.test';
const session = { token: 'p'.repeat(43), csrfToken: 'q'.repeat(43), expiresAt: '2099-01-01T00:00:00.000Z', policyVersion: customerPortalPolicy };
const status: PortalPaymentMethodStatus = { state: 'buyer_oauth_authorized_setup_unavailable', consentAvailable: true,
  setupCreationAvailable: false, replacementImplemented: false, nativeVerified: false };
function authorize() {
  const url = new URL('https://api.whop.com/oauth/authorize');
  url.search = new URLSearchParams({ response_type: 'code', client_id: 'app_kvKMQEHEskWmPe', redirect_uri: origin + '/api/customer-auth/callback',
    scope: 'openid member:payment_methods:use', state: 's'.repeat(43), nonce: 'n'.repeat(43), code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' }).toString();
  return url;
}
function fixture(value: unknown) {
  const calls: { path: string; options: RequestInit }[] = [];
  const transport = (async (path, options) => { calls.push({ path: String(path), options: options || {} }); return new Response(JSON.stringify(value), { status: 200 }); }) as PortalTransport;
  return { client: createCustomerPortalClient(storeId, transport), calls };
}

test('future delivery with unavailable fresh pricing keeps address controls read-only and date controls enabled', () => {
  const html = renderToStaticMarkup(<CustomerPortalDelivery delivery={{ id: deliveryId, subscriptionId, state: 'scheduled', version: 2,
    deliveryAt: '2099-01-01T00:00:00.000Z', editable: true, addressEditable: false,
    address: { name: 'Synthetic customer', line1: 'Synthetic address', city: 'Test', postalCode: '00000', country: 'US' } }} disabled={false} onSubmit={() => { throw Error('No SSR mutation'); }} />);
  assert.match(html, /fresh tax\/shipping pricing/); assert.match(html, /Only the future delivery date can change/);
  assert.match(html, /Billing cadence, accepted totals and existing billed orders will not change/);
  assert.equal((html.match(/readOnly=""/g) || []).length, 5);
  assert.equal((html.match(/<select[^>]*disabled=""/g) || []).length, 2);
  assert.doesNotMatch(html, /fieldset disabled/);
  assert.match(html, /type="datetime-local"/);
});

test('date-only client action sends no address/card/bank fields and preserves exact request identity', async () => {
  const f = fixture({ state: 'unknown' }), action = { subscriptionId, deliveryId, type: 'delivery' as const,
    requestId: randomUUID(), expectedVersion: 2, deliveryAt: '2099-01-01T00:00:00.000Z', confirmed: true as const };
  await f.client.perform(session, action); await f.client.perform(session, action);
  assert.equal(f.calls[0].options.method, 'PATCH'); assert.equal(f.calls[0].options.body, f.calls[1].options.body);
  const body = JSON.parse(String(f.calls[0].options.body)); assert.equal(body.address, undefined);
  assert.equal(body.expectedVersion, 2); assert.equal(body.requestId, action.requestId); assert.equal(body.deliveryAt, action.deliveryAt);
});

test('buyer permission status is read-only, strips provider fields and refuses fake replacement success', async () => {
  const f = fixture({ ...status, accessToken: 'DO_NOT_EXPOSE', payment_method_id: 'payt_DoNotExpose' });
  assert.deepEqual(await f.client.paymentMethodStatus(session, subscriptionId), status);
  assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/subscriptions/${subscriptionId}/payment-method`);
  assert.equal(f.calls[0].options.method, 'GET'); assert.equal(f.calls[0].options.body, undefined);
  for (const value of [{ ...status, nativeVerified: true }, { ...status, replacementImplemented: true }, { ...status, setupCreationAvailable: true },
    { ...status, state: 'card_replaced' }, {}]) assert.throws(() => readPortalPaymentMethodStatus(value), CustomerPortalError);
});

test('new permission scope is accepted only by its distinct validator with exact PKCE callback', () => {
  const valid = authorize(); assert.equal(safePortalPaymentMethodAuthorizeUrl(valid.href, origin), valid.href);
  assert.throws(() => safePortalAuthorizeUrl(valid.href, origin), CustomerPortalError);
  for (const mutate of [(url: URL) => { url.searchParams.set('scope', 'openid'); }, (url: URL) => { url.searchParams.set('scope', 'openid member:payment_methods:manage'); },
    (url: URL) => { url.searchParams.set('company_id', 'biz_Forged'); }, (url: URL) => { url.searchParams.set('login_hint', 'buyer@example.test'); },
    (url: URL) => { url.searchParams.set('redirect_uri', 'https://other.test/api/customer-auth/callback'); },
    (url: URL) => { url.searchParams.set('redirect_uri', origin + '/api/customer-auth/callback?subscription=private'); },
    (url: URL) => { url.searchParams.set('code_challenge_method', 'plain'); }]) {
    const url = authorize(); mutate(url); assert.throws(() => safePortalPaymentMethodAuthorizeUrl(url.href, origin), CustomerPortalError);
  }
});

test('permission request requires explicit buyer acceptance and both portal and genuine customer CSRF', async () => {
  const f = fixture({ authorizeUrl: authorize().href, setupCreationAvailable: false, replacementImplemented: false });
  for (const [csrf, accepted] of [['r'.repeat(43), false], ['short', true]] as const)
    await assert.rejects(f.client.beginPaymentMethodConsent(session, subscriptionId, csrf, accepted, origin), CustomerPortalError);
  assert.equal(f.calls.length, 0);
  assert.equal(await f.client.beginPaymentMethodConsent(session, subscriptionId, 'r'.repeat(43), true, origin), authorize().href);
  const call = f.calls[0], headers = call.options.headers as Record<string, string>;
  assert.equal(call.path, `/api/customer-portal/stores/${storeId}/subscriptions/${subscriptionId}/payment-method/consent`);
  assert.deepEqual(JSON.parse(String(call.options.body)), { accepted: true, allowOffSession: true, policyVersion: customerPortalPolicy });
  assert.equal(headers['X-Mulch-Portal-Token'], session.token); assert.equal(headers['X-Mulch-Portal-Csrf'], session.csrfToken);
  assert.equal(headers['X-Mulch-Customer-CSRF'], 'r'.repeat(43)); assert.equal(headers['X-CSRF-Token'], undefined);
  assert.equal(call.options.credentials, 'same-origin'); assert.equal(call.options.referrerPolicy, 'no-referrer');
});

test('UI distinguishes verified buyer permission from actual setup/card replacement and disables unsupported controls', () => {
  const authorized = renderToStaticMarkup(<CustomerPortalPaymentMethodControls status={status} disabled={false} onConsent={() => { throw Error('No SSR mutation'); }} />);
  assert.match(authorized, /saved card is not available/); assert.match(authorized, /initial enrollment does not prove a replacement/);
  assert.match(authorized, /new setup has not been created/); assert.match(authorized, /current saved method has not changed/);
  assert.doesNotMatch(authorized, /Request Whop buyer permission|type="text"|type="email"/);
  const unavailable = renderToStaticMarkup(<CustomerPortalPaymentMethodControls status={null} disabled={false} onConsent={() => { throw Error('No SSR mutation'); }} />);
  assert.match(unavailable, /disabled=""/); assert.match(unavailable, /no card is replaced now/);
  assert.doesNotMatch(unavailable, /Replace card|Retry payment|Refund/);
});
